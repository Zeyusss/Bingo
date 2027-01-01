import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { orderIdEitherType } from "@packages/utils/order-case-rows";
import {
  StorefrontTrust,
  TRUST_CASE_WINDOW_DAYS,
  TrustFacts,
  TrustThresholds,
  caseRateBpsOf,
  shortfallOf,
  storefrontTrustOf,
  trustRungOf,
  trustThresholdsOf,
  waitDaysOfRung,
} from "@packages/utils/trust-ladder";

const logger = createLogger("seller-trust");

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What a seller's money waits, read at the delivery that writes its earning.
 *
 * It lives in `packages/libs` rather than in the order service because two services ask the same
 * question about the same shop: the ledger asks what this order's wait is, and the storefront asks
 * what the shop's record looks like to a buyer. Two readers would drift, and the drift would be a
 * buyer reading a different record from the one the ledger paid on.
 *
 * Three answers for the wait, and the screen can tell them apart:
 *
 * - `override` - an admin set `sellers.releaseDelayDays` for this seller, and that number is the
 *   wait. It exists for the shop that needs a longer hold than either rung, and the admin screen is
 *   the only thing that writes it.
 * - `established` / `new` - the ladder decided it from the facts below.
 *
 * A read that fails answers the NEW rung, because a duration that cannot be read is not evidence of
 * a clean record and the longer wait is the direction to be wrong in.
 */
export type ReleaseTerms = {
  days: number;
  rung: "new" | "established" | "override";
  /** The facts the rung was decided on, or null when an override answered instead. */
  facts: TrustFacts | null;
  /** The thresholds in force, so a screen can say what the seller would have to reach. */
  thresholds: TrustThresholds;
  /**
   * What is still missing before the fast rung, in the seller's words, computed here so a screen
   * prints what the server measured. Empty on the fast rung and on an override - an override is an
   * admin's decision about this shop, and telling that seller they are three orders short of a rung
   * the admin has already overridden is a sentence about a rule that is not being applied to them.
   */
  shortfall: string[];
};

/** The thresholds in force, from the admin setting with the defaults for anything unreadable. */
export const trustThresholdsNow = async (client: any = prisma): Promise<TrustThresholds> => {
  try {
    const config = await client.site_config.findFirst({
      select: {
        trustEstablishedMinDeliveredOrders: true,
        trustEstablishedMaxCaseRateBps: true,
        trustEstablishedMinAccountAgeDays: true,
        trustReleaseBufferDays: true,
      },
    });
    return trustThresholdsOf({
      minDeliveredOrders: config?.trustEstablishedMinDeliveredOrders,
      maxCaseRateBps: config?.trustEstablishedMaxCaseRateBps,
      minAccountAgeDays: config?.trustEstablishedMinAccountAgeDays,
      releaseBufferDays: config?.trustReleaseBufferDays,
    });
  } catch (error: any) {
    logger.error(
      `Could not read the trust ladder, so its starting thresholds are in force: ${error?.message ?? error}`,
    );
    return trustThresholdsOf(null);
  }
};

/** The two counts a delivered-order aggregation returns for one shop, or for every shop at once. */
type DeliveredCounts = { all: number; inWindow: number };

/**
 * The stage that counts a shop's delivered orders: the whole record, and the part inside the window.
 *
 * The window is measured from the DELIVERY rather than from the sale, because the question the case
 * rate asks is about orders that had a chance to go wrong: a parcel delivered last week has had its
 * return window, and one delivered yesterday has not. `createdAt` is the fallback for a row written
 * before `deliveredAt` was stamped, so an old order is counted in the window it was placed in rather
 * than dropped from both counts.
 */
const deliveredCountsStage = (windowStart: Date) => ({
  $group: {
    _id: { $toString: "$shopId" },
    all: { $sum: 1 },
    inWindow: {
      $sum: {
        $cond: [
          {
            $gte: [
              { $ifNull: ["$deliveredAt", "$createdAt"] },
              { $date: windowStart.toISOString() },
            ],
          },
          1,
          0,
        ],
      },
    },
  },
});

const countOfReply = (reply: unknown, field: string): number => {
  const rows = Array.isArray(reply) ? reply : [];
  const first: any = rows[0];
  return typeof first?.[field] === "number" ? first[field] : 0;
};

/**
 * The three facts the ladder is decided on, for one shop.
 *
 * **Both id forms on both columns.** `orders.shopId` and `order_cases.shopId` are `@db.ObjectId` and
 * live rows hold the plain string too - a hand seed, a restore, a one-off script - while a typed
 * filter is cast to an ObjectId before it is sent. A typed read undercounts the cases and the
 * delivered orders of exactly those shops, and the case count is the one that matters: a shop whose
 * cases are invisible to this read has a clean rate by construction and is promoted to the fast rung
 * on a record nobody looked at. `orderIdEitherType` is the same both-forms match the wallet reads
 * use, so a shop cannot be counted one way here and another way there.
 *
 * The case rate is over a window, not over the shop's whole life: a case opened two years ago is not
 * evidence about this quarter, and the window is long enough to contain the case window of every
 * order in it. Its denominator is the orders delivered in that window, not the shop's whole record.
 */
export const trustFactsForShop = async (
  shopId: string,
  client: any = prisma,
): Promise<TrustFacts | null> => {
  const windowStart = new Date(Date.now() - TRUST_CASE_WINDOW_DAYS * DAY_MS);
  try {
    const [deliveredReply, casesReply, shop] = await Promise.all([
      client.orders.aggregateRaw({
        pipeline: [
          {
            $match: {
              shopId: orderIdEitherType(shopId),
              deliveryStatus: "Delivered",
              // A soft-deleted order earns nothing, so it is not part of the record the ladder is
              // reading: counting it would credit a seller for orders the platform has removed.
              isDeleted: { $ne: true },
            },
          },
          deliveredCountsStage(windowStart),
        ],
      }),
      client.order_cases.aggregateRaw({
        pipeline: [
          {
            $match: {
              shopId: orderIdEitherType(shopId),
              openedAt: { $gte: { $date: windowStart.toISOString() } },
            },
          },
          { $count: "n" },
        ],
      }),
      client.shops.findUnique({
        where: { id: shopId },
        select: { sellers: { select: { createdAt: true } } },
      }),
    ]);
    const deliveredOrders = countOfReply(deliveredReply, "all");
    const deliveredInWindow = countOfReply(deliveredReply, "inWindow");
    const casesInWindow = countOfReply(casesReply, "n");
    const createdAt = (shop as any)?.sellers?.createdAt;
    const opened = createdAt ? new Date(createdAt) : null;
    const accountAgeDays =
      opened && !Number.isNaN(opened.getTime())
        ? Math.max(0, Math.floor((Date.now() - opened.getTime()) / DAY_MS))
        : 0;
    return {
      deliveredOrders,
      deliveredInWindow,
      casesInWindow,
      caseRateBps: caseRateBpsOf(deliveredInWindow, casesInWindow),
      accountAgeDays,
    };
  } catch (error: any) {
    logger.error(
      `Could not read the trust facts for shop ${shopId}, so the longer wait applies: ${error?.message ?? error}`,
    );
    return null;
  }
};

/**
 * What this shop's money waits, and why.
 *
 * The override is read first and answers on its own: an admin who set a number meant it, and the
 * facts behind the rung are not read at all in that case. Otherwise the facts decide the rung and the
 * rung decides the wait.
 */
export const releaseTermsForShop = async (
  shopId: string,
  client: any = prisma,
): Promise<ReleaseTerms> => {
  const thresholds = await trustThresholdsNow(client);
  try {
    const shop = await client.shops.findUnique({
      where: { id: shopId },
      select: { sellers: { select: { releaseDelayDays: true } } },
    });
    const configured = (shop as any)?.sellers?.releaseDelayDays;
    if (typeof configured === "number" && Number.isFinite(configured)) {
      return {
        days: Math.max(0, configured),
        rung: "override",
        facts: null,
        thresholds,
        shortfall: [],
      };
    }
  } catch (error: any) {
    logger.error(
      `Could not read shop ${shopId}'s release override, so the ladder decides: ${error?.message ?? error}`,
    );
  }

  const facts = await trustFactsForShop(shopId, client);
  if (!facts) {
    return {
      days: waitDaysOfRung("new"),
      rung: "new",
      facts: null,
      thresholds,
      shortfall: [],
    };
  }
  const { rung } = trustRungOf(facts, thresholds);
  return {
    days: waitDaysOfRung(rung),
    rung,
    facts,
    thresholds,
    shortfall: rung === "established" ? [] : shortfallOf(facts, thresholds),
  };
};

const EMPTY_FACTS: TrustFacts = {
  deliveredOrders: 0,
  deliveredInWindow: 0,
  casesInWindow: 0,
  caseRateBps: 0,
  accountAgeDays: 0,
};

/**
 * What the storefront may say about this shop, from the same read the ledger uses.
 *
 * A shop whose facts cannot be read publishes nothing: the line is a claim about a record, and a
 * failed read is not evidence of a good one.
 */
export const storefrontTrustForShop = async (
  shopId: string,
  client: any = prisma,
): Promise<StorefrontTrust> => {
  const facts = await trustFactsForShop(shopId, client);
  if (!facts) return storefrontTrustOf({ ...EMPTY_FACTS });
  return storefrontTrustOf(facts);
};

/** One shop's rung and facts, for the admin census: the same decision the ledger makes. */
export type LadderCensusRow = {
  shopId: string;
  rung: "new" | "established" | "override";
  facts: TrustFacts;
};

/**
 * Every shop's rung, from two aggregations and one list rather than a read per shop.
 *
 * The admin card has to answer "how many sellers are on each rung" without a query per seller, and
 * the answer has to be the same decision the ledger makes - so this groups the two counts across all
 * shops and runs the same `trustRungOf` over each row. A shop with an override is counted apart: its
 * wait is an admin's number, not a rung.
 */
export const ladderCensus = async (client: any = prisma): Promise<LadderCensusRow[]> => {
  const thresholds = await trustThresholdsNow(client);
  const windowStart = new Date(Date.now() - TRUST_CASE_WINDOW_DAYS * DAY_MS);
  const [shops, deliveredReply, casesReply] = await Promise.all([
    client.shops.findMany({
      select: {
        id: true,
        sellers: { select: { createdAt: true, releaseDelayDays: true } },
      },
    }),
    client.orders.aggregateRaw({
      pipeline: [
        { $match: { deliveryStatus: "Delivered", isDeleted: { $ne: true } } },
        deliveredCountsStage(windowStart),
      ],
    }),
    client.order_cases.aggregateRaw({
      pipeline: [
        { $match: { openedAt: { $gte: { $date: windowStart.toISOString() } } } },
        { $group: { _id: { $toString: "$shopId" }, n: { $sum: 1 } } },
      ],
    }),
  ]);
  const deliveredByShop = new Map<string, DeliveredCounts>();
  for (const row of Array.isArray(deliveredReply) ? deliveredReply : []) {
    const key = String((row as any)?._id ?? "");
    if (!key) continue;
    deliveredByShop.set(key, {
      all: Number((row as any)?.all ?? 0),
      inWindow: Number((row as any)?.inWindow ?? 0),
    });
  }
  const casesByShop = new Map<string, number>();
  for (const row of Array.isArray(casesReply) ? casesReply : []) {
    const key = String((row as any)?._id ?? "");
    if (!key) continue;
    casesByShop.set(key, Number((row as any)?.n ?? 0));
  }
  const rows: LadderCensusRow[] = [];
  for (const shop of Array.isArray(shops) ? shops : []) {
    const id = String((shop as any)?.id ?? "");
    if (!id) continue;
    const seller = (shop as any)?.sellers;
    const counts = deliveredByShop.get(id) ?? { all: 0, inWindow: 0 };
    const cases = casesByShop.get(id) ?? 0;
    const opened = seller?.createdAt ? new Date(seller.createdAt) : null;
    const accountAgeDays =
      opened && !Number.isNaN(opened.getTime())
        ? Math.max(0, Math.floor((Date.now() - opened.getTime()) / DAY_MS))
        : 0;
    const facts: TrustFacts = {
      deliveredOrders: counts.all,
      deliveredInWindow: counts.inWindow,
      casesInWindow: cases,
      caseRateBps: caseRateBpsOf(counts.inWindow, cases),
      accountAgeDays,
    };
    const configured = seller?.releaseDelayDays;
    const rung =
      typeof configured === "number" && Number.isFinite(configured)
        ? "override"
        : trustRungOf(facts, thresholds).rung;
    rows.push({ shopId: id, rung, facts });
  }
  return rows;
};
