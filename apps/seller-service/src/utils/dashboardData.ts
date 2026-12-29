import prisma from "@packages/libs/prisma";
import { businessDayWhere, businessDaysIn } from "@packages/utils/day-window";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import {
  NET_MONEY_SELECT,
  atRiskOf,
  connectedAccountLossOf,
  reportedRevenueOfBothHomes,
  netSaleOrderWhere,
  saleOrderWhere,
  revenueOfBothHomes,
} from "@packages/utils/order-status";
import { readPaymentDrifts, withPaymentDrift } from "@packages/utils/payment-drift";
import { chargebackLossRecorded } from "@packages/utils/reconciliation-chargeback";
import { earningsTotalsOf } from "@packages/utils/order-money";
import { splitPercentages } from "@packages/utils/percent-split";
// The order's status is decided in one place and this widget reads it there: the same reader the
// seller's orders list and the buyer's order page fold through. Both halves live in the package so
// that the seller service can reach them without a second implementation.
import {
  cancellationForHeadline,
  HEADLINE_CASE_SELECT,
  HEADLINE_CASH_ENTRY,
  readHeadlineForOrder,
  storedHeadlineEvent,
} from "@packages/utils/order-headline-for-order";
import { ORDER_HEADLINE_UNAVAILABLE } from "@packages/utils/order-headline";
import { readOrderLog } from "@packages/utils/order-log-rows";
import {
  orderStateForScreen,
  projectionIsCurrent,
  refundUnattributedOf,
  type StoredOrderEvent,
} from "@packages/utils/order-state";
import { conversionFieldOf, isConversionFailure } from "@packages/utils/conversion-failure";
import { stringKeyedOrderIds, withShopScope } from "@packages/utils/shop-scoped-orders";

/**
 * A row's own state, from the snapshot the money select carries.
 *
 * Two facts this file prices live in two homes - the refund state and the unattributed mark - and
 * the readers that price them have to see both. `events` is empty because these lists never fold a
 * log: the snapshot is what the writers left on the row, and `orderStateForScreen` answers from the
 * log only when the snapshot cannot prove it is current, which for a list means "the columns are
 * all there is", exactly where these readers were before the snapshot existed.
 */
const stateOfRow = (order: {
  stateProjection?: unknown;
  stateVersion?: unknown;
  /**
   * The row's refund figure. A list row whose snapshot is missing or stale falls back to the log,
   * which these readers never load - so the column is the only figure there is, and reading the
   * fold without it answers 0 over money that moved.
   */
  refundedMinor?: number | null;
}) =>
  orderStateForScreen(order.stateProjection, order.stateVersion, [], order.refundedMinor ?? null);

/** The unattributed mark as the rest of the money code reads it: the column, then the fold. */
const markedUnattributed = (order: {
  refundUnattributedAt?: Date | string | null;
  stateProjection?: unknown;
  stateVersion?: unknown;
}) => refundUnattributedOf({ refundUnattributedAt: order.refundUnattributedAt ?? null, state: stateOfRow(order) });

const COUNTRY_COORDS: Record<string, { lat: number; lng: number }> = {
  USA: { lat: 37.7749, lng: -122.4194 },
  Egypt: { lat: 30.0444, lng: 31.2357 },
  UK: { lat: 51.5074, lng: -0.1278 },
  Germany: { lat: 52.52, lng: 13.405 },
  Canada: { lat: 45.4215, lng: -75.6997 },
  France: { lat: 48.8566, lng: 2.3522 },
  Italy: { lat: 41.9028, lng: 12.4964 },
  Spain: { lat: 40.4168, lng: -3.7038 },
  Netherlands: { lat: 52.3676, lng: 4.9041 },
  Belgium: { lat: 50.8503, lng: 4.3517 },
  Switzerland: { lat: 46.9479, lng: 7.4474 },
  Austria: { lat: 48.2082, lng: 16.3738 },
  Sweden: { lat: 59.3293, lng: 18.0686 },
  Norway: { lat: 59.9139, lng: 10.7522 },
  Denmark: { lat: 55.6761, lng: 12.5683 },
  Finland: { lat: 60.1699, lng: 24.9384 },
  Poland: { lat: 52.2297, lng: 21.0122 },
  Czech: { lat: 50.0755, lng: 14.4378 },
  Hungary: { lat: 47.4979, lng: 19.0402 },
  Romania: { lat: 44.4268, lng: 26.1025 },
  Bulgaria: { lat: 42.6977, lng: 23.3219 },
  Greece: { lat: 37.9838, lng: 23.7275 },
  Portugal: { lat: 38.7223, lng: -9.1393 },
  Ireland: { lat: 53.3498, lng: -6.2603 },
  Australia: { lat: -33.8688, lng: 151.2093 },
  NewZealand: { lat: -41.2866, lng: 174.7756 },
  Japan: { lat: 35.6762, lng: 139.6503 },
  SouthKorea: { lat: 37.5665, lng: 126.978 },
  China: { lat: 39.9042, lng: 116.4074 },
  India: { lat: 28.6139, lng: 77.209 },
  Brazil: { lat: -23.5505, lng: -46.6333 },
  Argentina: { lat: -34.6118, lng: -58.396 },
  Chile: { lat: -33.4489, lng: -70.6693 },
  Mexico: { lat: 19.4326, lng: -99.1332 },
  Colombia: { lat: 4.711, lng: -74.0721 },
  Peru: { lat: -12.0464, lng: -77.0428 },
  Venezuela: { lat: 10.4806, lng: -66.9036 },
  SouthAfrica: { lat: -26.2041, lng: 28.0473 },
  Nigeria: { lat: 9.082, lng: 8.6753 },
  Kenya: { lat: -1.2921, lng: 36.8219 },
  Morocco: { lat: 31.7917, lng: -7.0926 },
  Algeria: { lat: 36.7538, lng: 3.0588 },
  Tunisia: { lat: 36.8065, lng: 10.1815 },
  Turkey: { lat: 39.9334, lng: 32.8597 },
  Israel: { lat: 31.7683, lng: 35.2137 },
  SaudiArabia: { lat: 24.7136, lng: 46.6753 },
  UAE: { lat: 25.2048, lng: 55.2708 },
  Qatar: { lat: 25.2854, lng: 51.531 },
  Kuwait: { lat: 29.3759, lng: 47.9774 },
  Bahrain: { lat: 26.0667, lng: 50.5577 },
  Oman: { lat: 23.588, lng: 58.3829 },
  Jordan: { lat: 31.9454, lng: 35.9284 },
  Lebanon: { lat: 33.8935, lng: 35.5016 },
  Syria: { lat: 33.5138, lng: 36.2765 },
  Iraq: { lat: 33.3152, lng: 44.3661 },
  Iran: { lat: 35.6892, lng: 51.389 },
  Pakistan: { lat: 33.6844, lng: 73.0479 },
  Bangladesh: { lat: 23.8103, lng: 90.4125 },
  SriLanka: { lat: 6.9271, lng: 79.8612 },
  Nepal: { lat: 27.7172, lng: 85.324 },
  Bhutan: { lat: 27.4716, lng: 89.6386 },
  Myanmar: { lat: 16.8661, lng: 96.1951 },
  Thailand: { lat: 13.7563, lng: 100.5018 },
  Vietnam: { lat: 21.0285, lng: 105.8542 },
  Cambodia: { lat: 11.5564, lng: 104.9282 },
  Laos: { lat: 17.9757, lng: 102.6331 },
  Malaysia: { lat: 3.139, lng: 101.6869 },
  Singapore: { lat: 1.3521, lng: 103.8198 },
  Indonesia: { lat: -6.2088, lng: 106.8456 },
  Philippines: { lat: 14.5995, lng: 120.9842 },
  Taiwan: { lat: 25.033, lng: 121.5654 },
  HongKong: { lat: 22.3193, lng: 114.1694 },
  Macau: { lat: 22.1987, lng: 113.5439 },
  Mongolia: { lat: 47.8864, lng: 106.9057 },
  Kazakhstan: { lat: 51.1694, lng: 71.4491 },
  Uzbekistan: { lat: 41.2995, lng: 69.2401 },
  Kyrgyzstan: { lat: 42.8746, lng: 74.5698 },
  Tajikistan: { lat: 38.5358, lng: 68.7791 },
  Turkmenistan: { lat: 37.9601, lng: 58.3261 },
  Azerbaijan: { lat: 40.4093, lng: 49.8671 },
  Georgia: { lat: 41.7151, lng: 44.8271 },
  Armenia: { lat: 40.1872, lng: 44.5152 },
  Ukraine: { lat: 50.4501, lng: 30.5234 },
  Belarus: { lat: 53.9045, lng: 27.5615 },
  Lithuania: { lat: 54.6872, lng: 25.2797 },
  Latvia: { lat: 56.9496, lng: 24.1052 },
  Estonia: { lat: 59.4369, lng: 24.7536 },
  Russia: { lat: 55.7558, lng: 37.6176 },
  Iceland: { lat: 64.9631, lng: -19.0208 },
  Malta: { lat: 35.9375, lng: 14.3754 },
  Cyprus: { lat: 35.1264, lng: 33.4299 },
  Croatia: { lat: 45.815, lng: 15.9819 },
  Slovenia: { lat: 46.0569, lng: 14.5058 },
  Slovakia: { lat: 48.1486, lng: 17.1077 },
  Serbia: { lat: 44.7866, lng: 20.4489 },
  Bosnia: { lat: 43.8564, lng: 18.4131 },
  Montenegro: { lat: 42.4304, lng: 19.2594 },
  Albania: { lat: 41.3275, lng: 19.8187 },
  NorthMacedonia: { lat: 42.0027, lng: 21.4262 },
  Kosovo: { lat: 42.6629, lng: 21.1655 },
  Moldova: { lat: 47.0105, lng: 28.8638 },
  Luxembourg: { lat: 49.6116, lng: 6.1319 },
  Liechtenstein: { lat: 47.166, lng: 9.5554 },
  Monaco: { lat: 43.7384, lng: 7.4246 },
  Andorra: { lat: 42.5063, lng: 1.5218 },
  SanMarino: { lat: 43.9424, lng: 12.4578 },
  Vatican: { lat: 41.9029, lng: 12.4534 },
};

export async function fetchShopRevenueData(
  sellerId: string,
  period: "7d" | "30d" | "90d" = "30d",
) {
  const days = period === "7d" ? 7 : period === "30d" ? 30 : 90;
  // The seller's days, not the server's: the columns used to be UTC days with UTC
  // dates on them, so a sale at 00:30 in Cairo was plotted on the previous day
  // (row 418's defect, on the chart).
  const dataPoints = businessDaysIn(days);

  const startDate = dataPoints[0].start;
  const endDate = dataPoints[dataPoints.length - 1].end;

  const orders = await prisma.orders.findMany({
    where: {
      createdAt: { gte: startDate, lte: endDate },
      ...saleOrderWhere(),
      shop: { sellerId },
    },
    // This is the SALES chart, and its basis is the order's own money on the day the
    // order was placed: net of refunds, and NOT net of a chargeback loss.
    //
    // It used to read `reportedRevenueOf` so that it agreed with the card above it, and that
    // agreement is what put two different questions in one series. A loss decided today on an
    // order placed forty days ago left the seller's balance today; subtracting it from the
    // day the order was placed moves money backwards in time and leaves the day it actually
    // left unexplained. The loss belongs to the money chart, which is bucketed by the day the
    // movement happened, and only that one may say "net of recorded chargeback losses".
    select: {
      total: true,
      refundedMinor: true,
      refundSettledMinor: true,
      refundStatus: true,
      refundUnattributedAt: true,
      // The fold's snapshot, for the same reason as the money columns: the chart prices from it too.
      stateProjection: true,
      stateVersion: true,
      // The payment a drift is about, read so the chart can ask the payment rather than the copy
      // of the fact that the fan-out leaves on this row.
      paymentIntentId: true,
      chargebackLostMinor: true,
      createdAt: true,
    },
  });

  const revenueByLabel = new Map(dataPoints.map((d) => [d.label, 0]));
  for (const order of withPaymentDrift(orders, await readPaymentDrifts(prisma))) {
    const point = dataPoints.find(
      (d) => order.createdAt >= d.start && order.createdAt <= d.end,
    );
    if (point) {
      revenueByLabel.set(
        point.label,
        (revenueByLabel.get(point.label) || 0) + revenueOfBothHomes(order, stateOfRow(order)),
      );
    }
  }

  const data = dataPoints.map((d) => ({
    x: d.label,
    y: revenueByLabel.get(d.label) || 0,
  }));

  return [
    {
      id: "sales",
      color: "hsl(190, 80%, 60%)",
      data,
    },
  ];
}

/**
 * The seller's money chart: what moved in their balance, bucketed by the day it moved.
 *
 * The sales chart above answers "what did this shop sell, by the day it sold it". This one
 * answers the question the seller asks when the balance drops: what moved, and when. They
 * are different bases and they must stay different, because a loss decided today on an order
 * placed forty days ago belongs to today on this chart and to forty days ago on the other -
 * and a single series cannot do both without being wrong about one of them.
 *
 * Built from the ledger rather than from the orders, because the ledger is the record of what
 * moved: a credit is money into the wallet, a debit is money out of it, and the day the row
 * was written is the day it happened. `availableAt` is not that day - it is when a credit
 * becomes withdrawable, which is a promise about the future rather than a movement - so the
 * bucket is the row's own creation time.
 *
 * This is the only chart that may say "net of recorded chargeback losses", because it is the
 * only one where a chargeback loss is on the day it happened.
 */
/**
 * The shop's ledger rows in the window, and the rows Prisma could not read.
 *
 * The chart's own read selects `createdAt`, which the schema declares required, so a row
 * written without one - or with a value that is not a date, or an `amountMinor` that is not a
 * number - makes Prisma throw `P2032` before any row arrives. `if (!row.createdAt) continue`
 * below cannot save that: it guards a row that never gets this far. On a shop that has one such
 * row the seller's money chart answered 500, which tells them nothing and tells us nothing when
 * they report it.
 *
 * So the read is guarded the way the wallet's ledger read is (`seller-ledger-malformed.ts`): the
 * unreadable rows are named by reading ids without the columns that cannot convert, then
 * bisecting, and the chart is built from the rest. The count and a sample travel with the series
 * so a smaller figure has a cause on the page rather than looking like a quiet week.
 */
const MONEY_CHART_GAP_SAMPLE = 20;
const MONEY_CHART_SELECT = { amountMinor: true, direction: true, createdAt: true } as const;
type MoneyChartRow = { amountMinor?: number | null; direction?: string | null; createdAt?: Date | null };

/** Ids of this shop's ledger rows whose columns cannot be deserialized, found by bisection. */
const unreadableLedgerRows = async (shopId: string): Promise<string[]> => {
  // Every id, without the columns that cannot convert: this read cannot fail on the row it is
  // looking for, which is the whole reason it comes first.
  const ids = (
    (await prisma.ledger_entries.findMany({ where: { shopId }, select: { id: true } })) as { id: string }[]
  ).map((row) => row.id);
  const bad: string[] = [];
  const probe = async (chunk: string[]): Promise<void> => {
    if (chunk.length === 0) return;
    try {
      // The chart's own selection plus the id, so the probe fails on exactly what the chart
      // fails on and not on one column of it.
      await prisma.ledger_entries.findMany({
        where: { shopId, id: { in: chunk } },
        select: { id: true, ...MONEY_CHART_SELECT },
      });
    } catch (error) {
      // A failure that names no column is about the request (a malformed id raises P2023 and
      // names none), not about a value in a row: bisecting on it would attribute the failure to a
      // row that is fine, and the page would say a row could not be read.
      if (!isConversionFailure(error) || conversionFieldOf(error) === "unknown") throw error;
      if (chunk.length === 1) {
        bad.push(chunk[0]);
        return;
      }
      const half = Math.ceil(chunk.length / 2);
      await probe(chunk.slice(0, half));
      await probe(chunk.slice(half));
    }
  };
  // Chunks of 200 keep a healthy ledger to a handful of reads; the bisection narrows a chunk
  // that failed to the rows themselves.
  for (let i = 0; i < ids.length; i += 200) await probe(ids.slice(i, i + 200));
  return bad;
};

const ledgerRowsForChart = async (
  shopId: string,
  startDate: Date,
  endDate: Date,
): Promise<{ rows: MoneyChartRow[]; gap: { count: number; ids: string[] } }> => {
  const where = { shopId, createdAt: { gte: startDate, lte: endDate } };
  try {
    const rows = (await prisma.ledger_entries.findMany({ where, select: MONEY_CHART_SELECT })) as MoneyChartRow[];
    return { rows, gap: { count: 0, ids: [] } };
  } catch (error) {
    if (!isConversionFailure(error) || conversionFieldOf(error) === "unknown") throw error;
    const unreadable = await unreadableLedgerRows(shopId);
    const rows = unreadable.length
      ? ((await prisma.ledger_entries.findMany({
          where: { ...where, id: { notIn: unreadable } },
          select: MONEY_CHART_SELECT,
        })) as MoneyChartRow[])
      : [];
    return { rows, gap: { count: unreadable.length, ids: unreadable } };
  }
};

export async function fetchShopMoneyChart(
  sellerId: string,
  period: "7d" | "30d" | "90d" = "30d",
) {
  const days = period === "7d" ? 7 : period === "30d" ? 30 : 90;
  const dataPoints = businessDaysIn(days);
  const startDate = dataPoints[0].start;
  const endDate = dataPoints[dataPoints.length - 1].end;

  const shop = await prisma.shops.findUnique({ where: { sellerId }, select: { id: true } });
  // No shop is no ledger, so there is nothing unreadable to report: the same shape as the
  // charted answer, with a zero gap, so a reader never has to test for the field's presence.
  if (!shop)
    return [
      {
        id: "money",
        color: "hsl(150, 70%, 45%)",
        data: dataPoints.map((d) => ({ x: d.label, y: 0 })),
        ledgerGapCount: 0,
        ledgerGapEntryIds: [] as string[],
      },
    ];

  // Every row the shop's ledger holds in the window. The amount is in minor units and the
  // direction is the row's own field, so the sum is a subtraction rather than a sign the
  // reader has to infer: a credit adds, a debit subtracts, and anything that is neither is
  // refused by the ledger's writer rather than guessed at here.
  const { rows, gap } = await ledgerRowsForChart(shop.id, startDate, endDate);

  const byLabel = new Map(dataPoints.map((d) => [d.label, 0]));
  for (const row of rows) {
    if (!row.createdAt) continue;
    const point = dataPoints.find((d) => row.createdAt! >= d.start && row.createdAt! <= d.end);
    if (!point) continue;
    const amount = Math.round(Number(row.amountMinor ?? 0)) / 100;
    const signed = String(row.direction) === "debit" ? -amount : amount;
    byLabel.set(point.label, (byLabel.get(point.label) || 0) + signed);
  }

  return [
    {
      id: "money",
      color: "hsl(150, 70%, 45%)",
      data: dataPoints.map((d) => ({ x: d.label, y: byLabel.get(d.label) || 0 })),
      // Rows of this shop's ledger that could not be read, and are therefore in no bar above: a
      // row with no readable date cannot be said to belong to a day, so it is left out rather
      // than guessed in. Counted and sampled, the wallet's own shape, so the difference between
      // this chart and a seller's arithmetic is explainable instead of a smaller number with no
      // cause on the page.
      ledgerGapCount: gap.count,
      ledgerGapEntryIds: gap.ids.slice(0, MONEY_CHART_GAP_SAMPLE),
    },
  ];
}

// Why the storefront does not show this shop, in words the seller can act on.
// Null when it is visible.
//
// The three arms are the storefront's own: product-service's visibleShopIds keeps
// a shop only when its seller is verified, not blocked and not deleted, and the
// shop itself is not deleted (liveVerifiedSellerIs + notDeletedOptional in
// @packages/libs/mongo/unset). Written out here because the dashboard needs to
// name the reason, not just the boolean - and
// tests/unit/seller-active-listings-status.spec.ts asserts this agrees with the
// shared clause on every combination.
export type ShopHiddenReason = "blocked" | "unverified" | "deleted" | null;

export const shopHiddenReasonOf = (shop: {
  isDeleted?: boolean | null;
  sellers?: {
    isVerified?: boolean | null;
    isBlocked?: boolean | null;
    isDeleted?: boolean | null;
  } | null;
}): ShopHiddenReason => {
  const seller = shop.sellers;
  if (shop.isDeleted === true || seller?.isDeleted === true) return "deleted";
  if (seller?.isBlocked === true) return "blocked";
  if (seller?.isVerified !== true) return "unverified";
  return null;
};

export async function fetchShopStats(sellerId: string) {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: {
      id: true,
      isDeleted: true,
      // The seller's own arms of the storefront's visibility test, read in the
      // same query that finds the shop so a hidden shop costs nothing extra.
      sellers: { select: { isVerified: true, isBlocked: true, isDeleted: true } },
    },
  });

  if (!shop) {
    return {
      totalProducts: 0,
      activeListings: 0,
      ordersToday: 0,
      salesTotal: 0,
      totalRevenue: 0,
      refundsTotal: 0,
      earningsTotal: 0,
      lossesDeductedTotal: 0,
      lossesExceedingEarningTotal: 0,
      unpricedCount: 0,
      atRiskTotal: 0,
      connectedAccountLossTotal: 0,
      conversionRate: 0,
      shopHiddenReason: null,
    };
  }

  const hiddenReason = shopHiddenReasonOf(shop);

  // The shop's orders are not all keyed the same way, and every read below that scopes by
  // `shopId` was blind to the difference. `orders.shopId` is `String @db.ObjectId`, so a typed
  // filter coerces the value and cannot match a row written with the same id as a plain string.
  // On the measured shop that is 59 orders, 31 of them paid - and the revenue card said the
  // figure counted them while the payments page's did. The raw read answers the anomalous ids
  // only, and `withShopScope` puts both arms into the where below.
  const stringKeyedIds = await stringKeyedOrderIds(prisma, shop.id);

  const [
    totalProducts,
    activeListings,
    ordersToday,
    revenueRows,
    totalVisitors,
  ] = await Promise.all([
    prisma.products.count({
      where: withProductNotDeleted({ shopId: shop.id, }),
    }),
    // "Active listings" is what a buyer can see, so it is the storefront's own
    // definition: status Active and not deleted (product-service's listings filter
    // exactly that). It used to be "has stock and is not deleted", which counted
    // Draft and Pending products as live - a seller read twelve and buyers saw
    // eight (row 320). Stock is not part of it either way: an Active product with
    // nothing left is still on the storefront.
    //
    // A shop the storefront does not show has no live listings whatever is in its
    // catalogue, because the storefront filters the shop before it filters the
    // products. Counting them anyway made the card's "Live on your storefront" a
    // lie for a blocked or unverified shop: it reported listings buyers could not
    // reach. The reason travels back with the count so the card can say why it is
    // zero instead of leaving the seller to wonder where their listings went.
    hiddenReason
      ? Promise.resolve(0)
      : prisma.products.count({
          where: withProductNotDeleted({
            shopId: shop.id,
            status: "Active",
          }),
        }),
    prisma.orders.count({
      where: withShopScope(
        {
          shopId: shop.id,
          // The seller's own day, not the server's: Cairo midnight to Cairo
          // midnight, read from the timezone database rather than assumed (row 418).
          // The card says which day it is, because a number that rolls over at a
          // different hour from the person reading it is a number they cannot trust.
          createdAt: businessDayWhere(),
          ...saleOrderWhere(),
        },
        shop.id,
        stringKeyedIds,
      ),
    }),
    // A sum the database cannot do: the figure is total minus refundedMinor, and
    // _sum cannot subtract a second per-row column. findMany plus reduce, the
    // shape the charts in this file already use.
    prisma.orders.findMany({
      where: withShopScope({ shopId: shop.id, ...netSaleOrderWhere() }, shop.id, stringKeyedIds),
      select: NET_MONEY_SELECT,
    }),
    prisma.shopAnalytics.findUnique({
      where: { shopId: shop.id },
      select: { totalVisitors: true },
    }),
  ]);

  // An order counts as a sale exactly when it is worth money on the revenue card
  // beside it. Fully refunded drops out, and so does a refund with nothing
  // attributed to it; a partly refunded order still counts, because it kept
  // something. Counting every Paid row made the numerator disagree with the
  // revenue next to it, and with the clamp gone that disagreement prints as an
  // overstated rate rather than hiding in a capped score.
  const totalOrders = revenueRows.filter((order) => revenueOfBothHomes(order, stateOfRow(order)) > 0).length;

  // Paid orders over unique signed-in visitors, and no clamp.
  //
  // The clamp at 100 hid the only interesting thing this ratio can say: a rate
  // above 100% means the denominator is not counting the traffic that placed the
  // orders, which is true here - the visitor upsert runs in a handler that
  // requires a signed-in user, so anonymous visitors are never counted at all
  // (row 409). Clamping turned "the tracking is broken" into a perfect score, and
  // a perfect score reads as performance. The number is shown as it comes out and
  // the card names the population it is over.
  let conversionRate = 0;
  if (totalVisitors?.totalVisitors && totalOrders) {
    conversionRate = Math.round((totalOrders / totalVisitors.totalVisitors) * 100);
  }

  const shopWithRating = await prisma.shops.findUnique({
    where: { id: shop.id },
    select: { ratings: true },
  });

  const totalRevenue = revenueRows.reduce((sum, order) => sum + reportedRevenueOfBothHomes(order, stateOfRow(order)), 0);
  // The refunds behind the gap between what the shop took and what it kept. The
  // card leads with the net figure, which is what the seller is paid on; this is
  // the cause of it being lower than the money that passed through, and the card
  // names it rather than leaving a smaller number unexplained (row 407).
  //
  // That gap is two things and this line used to name both as refunds: the money
  // that went back to buyers, and the money a bank took as a decided chargeback
  // loss. `gross - netRevenueOf` is the refunds; `netRevenueOf - reportedRevenueOf`
  // is the loss, which is the same subtraction `reportedRevenueOf` performs, read
  // the other way. A lost chargeback printed as a refund tells a seller they paid
  // out money the bank took.
  const grossTotal = revenueRows.reduce((sum, order) => sum + Number(order.total ?? 0), 0);
  const netTotal = revenueRows.reduce((sum, order) => sum + revenueOfBothHomes(order, stateOfRow(order)), 0);
  const refundsTotal = grossTotal - netTotal;
  const lossesTotal = netTotal - totalRevenue;
  // The money in open chargebacks, reported beside the revenue rather than
  // subtracted from it: the bank has taken nothing yet (row 840). A dispute the bank
  // has decided is not open - the close records the loss and leaves the status
  // "disputed", so the status alone would carry a final loss for ever - and the card
  // says "open chargebacks", which has to be the population it counts.
  const atRiskTotal = revenueRows
    .filter((order) => order.refundStatus === "disputed" && !chargebackLossRecorded(order))
    .reduce((sum, order) => sum + atRiskOf(order), 0);

  // The part of the deduction the seller's wallet never carried. A destination charge paid
  // the seller's own connected account at capture, so the bank took the loss there and the
  // ledger correctly writes no debit for it - but `reportedRevenueOf` subtracts it from this
  // total all the same, because the seller did lose the money. Without this figure the drop
  // is explained against a balance that never moved, which reads as a bug in the balance or a
  // bug in the revenue and is neither. It is carried, not recomputed on the client, for the
  // same reason every other figure here is: one rule, in order-status.ts, and a screen that
  // says it only when there is something to say.
  const connectedAccountLossTotal = revenueRows.reduce(
    (sum, order) => sum + connectedAccountLossOf(order),
    0,
  );

  // The figure the card leads with, and the reason it is not the one above it.
  //
  // `totalRevenue` is what the orders kept before the platform took its cut; printing it as
  // earnings named money the platform had already kept, and the same number appeared on the
  // payments page with the fee beside it and "Your earnings" below, so the two screens
  // disagreed about which figure was the seller's money (row 1820). Earnings is net revenue
  // less the recorded fee, less the chargeback loss a person recorded.
  //
  // The rows it could not price are counted, not dropped: a cash order and a card order whose
  // fee was never recorded both answer null for the fee, and null is not zero. A headline that
  // summed around them would name a set it did not measure.
  const earnings = earningsTotalsOf(revenueRows);
  // What passed through the shop, before anything was given back or taken: the row the card
  // labels "Sales", beside the net figure, so a seller can see the gross without mistaking it
  // for their money.
  const salesTotal = revenueRows.reduce((sum, order) => sum + Number(order.total ?? 0), 0);

  return {
    totalProducts,
    activeListings,
    ordersToday,
    salesTotal,
    totalRevenue,
    refundsTotal,
    lossesTotal,
    earningsTotal: earnings.earningsMinor / 100,
    // The clamp, said out loud: a loss larger than its own row's earning is deducted only as
    // far as the row could absorb it, so the total's deduction is smaller than the losses
    // recorded. Both halves ride with the figure rather than one of them being inferred.
    lossesDeductedTotal: earnings.deductedLossMinor / 100,
    lossesExceedingEarningTotal: earnings.excessLossMinor / 100,
    unpricedCount: earnings.unpricedCount,
    atRiskTotal,
    connectedAccountLossTotal,
    conversionRate,
    averageRating: shopWithRating?.ratings || 0,
    shopHiddenReason: hiddenReason,
  };
}

export async function fetchShopRecentOrders(sellerId: string, limit = 5) {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true },
  });

  if (!shop) return [];

  const orders = await prisma.orders.findMany({
    where: {
      shopId: shop.id,
    },
    take: limit,
    orderBy: { createdAt: "desc" },
    include: {
      user: {
        select: { name: true },
      },
      items: true,
    },
  });

  // The badge in this widget shows the same status the seller's orders list shows, so it is read
  // the same way: from the order's log, through the one reader both screens use. It printed
  // `order.status` before, and on a row whose column was behind that badge read "Paid" on the
  // dashboard while the list one click away read "Cancelled" about the same order.
  //
  // The column is not consulted here at all - not as a fallback and not as a tiebreak. Where the
  // fold has no history to answer from, its own answer travels whole as `orderHeadline` and the
  // chip gets the one-word form of it in `statusLabel`. Falling back to the column there would
  // leave the defect standing in exactly the rows that are already broken, and would render a
  // guess in the same shape as a read row.
  const orderIds = orders.map((order) => order.id);
  // The same question the seller's list asks before it reads a log: a current projection already
  // answers, except that it does not carry the cancellation actor or cause.
  const historyIds = orders
    .filter((order) => {
      const projection = order.stateProjection;
      return !projectionIsCurrent(projection, order.stateVersion) || projection.status === "Cancelled";
    })
    .map((order) => order.id);
  const [eventRows, caseRows, handPaidRows] = await Promise.all([
    historyIds.length ? readOrderLog(prisma, historyIds) : [],
    orderIds.length
      ? prisma.order_cases.findMany({
          where: { orderId: { in: orderIds } },
          orderBy: [{ openedAt: "desc" }, { id: "desc" }],
          select: { orderId: true, ...HEADLINE_CASE_SELECT },
        })
      : [],
    orderIds.length
      ? prisma.ledger_entries.findMany({
          where: { orderId: { in: orderIds }, entryType: HEADLINE_CASH_ENTRY },
          select: { orderId: true },
        })
      : [],
  ]);
  const eventsByOrder = new Map<string, StoredOrderEvent[]>();
  for (const row of eventRows) {
    const event = storedHeadlineEvent(row);
    const events = eventsByOrder.get(row.orderId);
    if (events) events.push(event);
    else eventsByOrder.set(row.orderId, [event]);
  }
  const casesByOrder = new Map<string, (typeof caseRows)[number]>();
  for (const row of caseRows) {
    if (!casesByOrder.has(row.orderId)) casesByOrder.set(row.orderId, row);
  }
  const handPaidOrders = new Set(handPaidRows.map((row) => row.orderId));

  return orders.map((order) => {
    const events = eventsByOrder.get(order.id) ?? [];
    const state = orderStateForScreen(order.stateProjection, order.stateVersion, events, order.refundedMinor ?? null);
    const orderHeadline = readHeadlineForOrder(
      order,
      state,
      casesByOrder.get(order.id),
      handPaidOrders.has(order.id),
      cancellationForHeadline(events),
    );
    return {
      id: order.id,
      customerName: order.user?.name || "Anonymous",
      total: order.total || 0,
      // Still in the response for the clients that read this shape, and because the column stays
      // the sort key and the filter vocabulary. Nothing on this widget prints it.
      status: order.status,
      orderHeadline,
      // The badge is one word wide, so the service says the word. It is `Unknown` in exactly one
      // case: the headline the fold produced IS the unavailable pair, whose label is a sentence
      // and whose sentence names a cause (an order placed before we kept its history) that a chip
      // has neither the room nor the standing to print. Keyed on that pair and nothing else - NOT
      // on `state` being null, which is also true of an ordinary row with no readable projection
      // whose refund facts still produce a real headline ("Refund by hand"), and NOT on
      // `recordStep`, which is falsy on those same rows. Gating on `state` put `Unknown` on every
      // row of the live dashboard. `orderHeadline` still travels whole for the surfaces that have
      // room for the sentence.
      statusLabel: orderHeadline.label === ORDER_HEADLINE_UNAVAILABLE.label ? "Unknown" : orderHeadline.label,
      createdAt: order.createdAt.toISOString(),
      items: order.items.map((item: any) => ({
        name: `Product ${item.productId}`,
        quantity: item.quantity,
        price: item.price,
      })),
    };
  });
}

export async function fetchShopWorldActivity(sellerId: string) {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true },
  });

  if (!shop) return [];

  const shopAnalytics = await prisma.shopAnalytics.findUnique({
    where: { shopId: shop.id },
  });

  const ordersData = await prisma.orders.findMany({
    where: {
      shopId: shop.id,
      ...saleOrderWhere(),
      shippingAddressSnapshot: { not: null },
    },
    select: {
      id: true,
      shippingAddressSnapshot: true,
    },
  });

  const countryOrdersMap: Record<string, number> = {};
  const countryCitiesMap: Record<string, Set<string>> = {};

  ordersData.forEach((order) => {
    try {
      const shippingAddress = order.shippingAddressSnapshot as any;
      if (shippingAddress && typeof shippingAddress === "object") {
        const country = shippingAddress.country;
        const city = shippingAddress.city;

        if (country) {
          countryOrdersMap[country] = (countryOrdersMap[country] || 0) + 1;

          if (!countryCitiesMap[country]) {
            countryCitiesMap[country] = new Set();
          }
          if (city) {
            countryCitiesMap[country].add(city);
          }
        }
      }
    } catch {
      console.warn("Invalid shipping address data for order:", order.id);
    }
  });

  // Every country that has a visitor or an order, not only the ones the map can
  // place (row 266). The card's headline is the shop's global order activity, and
  // this used to keep only the countries present in COUNTRY_COORDS: a country
  // missing from that table lost its visitors and its orders from the total and
  // from the list, and nothing said so, so the total read as complete. The
  // countries the map cannot place come back with `placeable: false` and null
  // coordinates, and the card names them rather than dropping them.
  const stats = (shopAnalytics?.countryStats ?? {}) as Record<string, number>;
  const countries = [
    ...new Set([...Object.keys(stats), ...Object.keys(countryOrdersMap)]),
  ];

  const worldActivity = countries
    .map((country) => {
      const visitors = stats[country] ?? 0;
      const countryOrders = countryOrdersMap[country] || 0;
      const coords = COUNTRY_COORDS[country];

      return {
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        // The map can plot this country. Everything else still counts.
        placeable: Boolean(coords),
        orders: countryOrders,
        visitors: visitors,
        cities: Array.from(countryCitiesMap[country] || new Set()),
        country,
        conversionRate:
          visitors > 0
            ? Math.round(
                Math.min((countryOrders / visitors) * 100, 100) * 100,
              ) / 100
            : 0,
      };
    })
    .sort(
      (a, b) =>
        b.visitors - a.visitors ||
        b.orders - a.orders ||
        a.country.localeCompare(b.country),
    );

  return worldActivity;
}

export async function fetchShopVisitorAnalytics(sellerId: string) {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true },
  });

  if (!shop) return [];

  const shopAnalytics = await prisma.shopAnalytics.findUnique({
    where: { shopId: shop.id },
  });

  if (!shopAnalytics) {
    return {
      totalVisitors: 0,
      visits: 0,
      cityVisits: 0,
      topCountry: null,
      topState: null,
      countries: [],
      locations: [],
    };
  }

  const totalVisitors = shopAnalytics.totalVisitors || 0;
  const countryStats =
    (shopAnalytics.countryStats as Record<string, number>) || {};
  const cityStats = (shopAnalytics.cityStats as Record<string, number>) || {};

  const actualCountryTotal = Object.values(countryStats).reduce(
    (sum, count) => sum + count,
    0,
  );
  // Rows 413 and 428. A visit that carried both a country and a city is stored as a
  // pair (geoStats: { country: { city: visits } }), so those cities are filed under
  // their own country. What the pairs do not cover - rows written before geoStats
  // existed, and visits that reported only one half - is the remainder: per city,
  // cityStats minus what the pairs account for. The remainder cannot be attributed,
  // so it is "Unknown", except that with exactly one country every city is that
  // country's. No state count is recorded anywhere, so none is reported.
  const geoStats = ((shopAnalytics as any).geoStats ?? {}) as Record<
    string,
    Record<string, number>
  >;
  const onlyCountry =
    Object.keys(countryStats).length === 1 ? Object.keys(countryStats)[0] : null;

  const paired: { country: string; city: string; visitors: number }[] = [];
  const pairedByCity: Record<string, number> = {};
  for (const [country, cities] of Object.entries(geoStats)) {
    for (const [city, visitors] of Object.entries(cities || {})) {
      const n = Number(visitors) || 0;
      if (n <= 0) continue;
      paired.push({ country, city, visitors: n });
      pairedByCity[city] = (pairedByCity[city] || 0) + n;
    }
  }

  const remainder: { country: string; city: string; visitors: number }[] = [];
  for (const [city, visitors] of Object.entries(cityStats)) {
    const left = (Number(visitors) || 0) - (pairedByCity[city] || 0);
    if (left > 0) {
      remainder.push({ country: onlyCountry ?? "Unknown", city, visitors: left });
    }
  }

  const citiesOf = (country: string): string[] | null => {
    const fromPairs = Object.keys(geoStats[country] || {});
    if (onlyCountry === country) {
      return Array.from(new Set([...fromPairs, ...remainder.map((r) => r.city)]));
    }
    // Several countries: only the paired cities are known to belong to this one.
    return fromPairs.length > 0 ? fromPairs : null;
  };

  const countries = Object.entries(countryStats)
    .map(([country, visitors]) => ({
      country,
      visitors,
      states: null as number | null,
      cities: citiesOf(country),
      percentage:
        actualCountryTotal > 0
          ? Math.round((visitors / actualCountryTotal) * 100)
          : 0,
    }))
    .sort((a, b) => b.visitors - a.visitors);

  const locationTotal =
    paired.reduce((sum, r) => sum + r.visitors, 0) +
    remainder.reduce((sum, r) => sum + r.visitors, 0);
  const locations = [...paired, ...remainder]
    .map(({ country, city, visitors }) => ({
      country,
      state: city,
      visitors,
      cities: [city],
      percentage:
        locationTotal > 0 ? Math.round((visitors / locationTotal) * 100) : 0,
    }))
    .sort((a, b) => b.visitors - a.visitors);

  return {
    // Two populations, reported separately because the card shows both: the
    // headline is distinct signed-in visitors (one uniqueShopVisitors row per shop
    // and user), and every breakdown beneath it counts visits. A country row can
    // therefore be larger than the visitor count without either being wrong - they
    // answer different questions - so each share is reported with the number it is
    // a share of (row 553).
    totalVisitors,
    visits: actualCountryTotal,
    cityVisits: locationTotal,
    topCountry: countries[0] || null,
    topState: locations[0] || null,
    countries: countries.slice(0, 5),
    locations: locations.slice(0, 10),
  };
}

export async function fetchShopDeviceUsage(sellerId: string) {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true },
  });

  if (!shop) {
    return [
      { id: "Phone", label: "Phone", value: 0 },
      { id: "Tablet", label: "Tablet", value: 0 },
      { id: "Computer", label: "Computer", value: 0 },
    ];
  }

  const shopAnalytics = await prisma.shopAnalytics.findUnique({
    where: { shopId: shop.id },
  });

  if (!shopAnalytics || !shopAnalytics.deviceStats) {
    return [
      { id: "Phone", label: "Phone", value: 0 },
      { id: "Tablet", label: "Tablet", value: 0 },
      { id: "Computer", label: "Computer", value: 0 },
    ];
  }

  const deviceStats = shopAnalytics.deviceStats as Record<string, number>;
  const deviceCategories = {
    Phone: 0,
    Tablet: 0,
    Computer: 0,
  };

  Object.entries(deviceStats).forEach(([device, count]) => {
    const deviceLower = device.toLowerCase();
    if (
      deviceLower.includes("phone") ||
      deviceLower.includes("mobile") ||
      deviceLower.includes("android") ||
      deviceLower.includes("iphone")
    ) {
      deviceCategories.Phone += count;
    } else if (deviceLower.includes("tablet") || deviceLower.includes("ipad")) {
      deviceCategories.Tablet += count;
    } else {
      deviceCategories.Computer += count;
    }
  });

  // Row 427: the three shares are split together so they add up to 100. Rounding
  // each on its own printed 33 / 33 / 33 for three equal buckets.
  const [phone, tablet, computer] = splitPercentages([
    deviceCategories.Phone,
    deviceCategories.Tablet,
    deviceCategories.Computer,
  ]);

  return [
    { id: "Phone", label: "Phone", value: phone },
    { id: "Tablet", label: "Tablet", value: tablet },
    { id: "Computer", label: "Computer", value: computer },
  ];
}

export type TopSellingProductRow = {
  id: string;
  name: string;
  totalSold: number;
  revenue: number;
  rating: number;
  image?: string;
  category: string;
};

export type TopSellingProducts = {
  items: TopSellingProductRow[];
  // Over every product in the shop with a sale, not just the five rows above:
  // the card that prints these totals the whole shop, and the rows are a top
  // five. It is net of refunds - a refunded order keeps `Paid`, so a sum over
  // `saleOrderWhere` alone would carry money that went back - and `refundsTotal`
  // is the part subtracted, so the card can name it. Zeyad settled the basis on
  // 7 Dec: net, with the refunds it took out shown beside it.
  totalRevenue: number;
  totalSold: number;
  productsWithSales: number;
  // What went back on those same orders, so the card can name it beside the net
  // figure. Refunds live on the order (orders.refundedMinor), never on a line, so
  // the per-product rows allocate them by line value and the coupon the same way;
  // this figure does not allocate anything - it is each order's total less what it
  // still nets, so a discounted order reports its refunds and not its discount.
  refundsTotal: number;
  // The same lines before anything went back, so the card states the figure it
  // subtracted from instead of making the reader add the two numbers themselves -
  // and so this response carries the same pair the payments summary does (row 407).
  grossRevenue: number;
  // An order in this card's set whose refund the row cannot attribute (row 827):
  // it carries no refundedMinor, so the figure above cannot include it, and the
  // card says so rather than printing a total that silently leaves it out.
  refundsUnattributed: boolean;
};

const NO_TOP_SELLING: TopSellingProducts = {
  items: [],
  totalRevenue: 0,
  totalSold: 0,
  productsWithSales: 0,
  refundsTotal: 0,
  grossRevenue: 0,
  refundsUnattributed: false,
};

export async function fetchShopTopSellingProducts(
  sellerId: string,
): Promise<TopSellingProducts> {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true },
  });

  if (!shop) return NO_TOP_SELLING;

  const products = await prisma.products.findMany({
    where: withProductNotDeleted({ shopId: shop.id, }),
    select: {
      id: true,
      title: true,
      category: true,
      ratings: true,
      images: {
        select: { url: true },
        take: 1,
      },
    },
  });

  const productIds = products.map((p) => p.id);
  // Sold units and revenue, so only lines whose order took money: saleOrderWhere
  // is the one definition of that question, and it excludes soft-deleted orders.
  // Without the order filter an abandoned or cancelled cart ranked a product as a
  // best seller and booked revenue nobody paid - invisible in any screenshot,
  // because nothing on the card says which orders it read.
  const orderItems = await prisma.order_items.findMany({
    where: { productId: { in: productIds }, order: saleOrderWhere() },
    select: {
      id: true,
      productId: true,
      quantity: true,
      price: true,
      // What the line's order kept, so the line can be read net. A refund is
      // recorded on the order and nowhere on the line (orders.refundedMinor,
      // schema.prisma:516), so a line's share of what went back is its value
      // times the fraction its order kept. There is no per-line refund column to
      // read instead, and any other split would be a second arithmetic for the
      // same money.
      order: { select: { id: true, ...NET_MONEY_SELECT } },
    },
  });

  // What each order's lines were worth before anything went back. A line's share
  // of its order's money is its share of this, not of `orders.total`: the total
  // already has the coupon taken off it (payment.ts writes it as the shop's line
  // value minus that shop's discount), so dividing by it makes a discounted line
  // report the price it was listed at, and the difference between that and the
  // net reads back as a refund that never happened.
  //
  // Every line of those orders, not only the lines of the shop's live products.
  // The read above fetches products under withProductNotDeleted, so a product the
  // seller has since deleted is missing from it while `orders.total` still counts
  // its line. Built from the live lines alone, the denominator came out smaller
  // than the order, both shares clamped at 1, and the refund on that order read as
  // zero: the card overstated revenue by the deleted line's value and reported no
  // refund on an order that refunded (row 827). The lines already fetched are kept
  // as they are, and only the ones it could not see are added.
  const orderIds = [
    ...new Set(
      orderItems
        .map((item) => item.order?.id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const linesAlreadyFetched = new Set(orderItems.map((item) => item.id));
  const everyLineOfThoseOrders = orderIds.length
    ? await prisma.order_items.findMany({
        where: { orderId: { in: orderIds } },
        select: { id: true, orderId: true, price: true, quantity: true },
      })
    : [];
  const orderLinesGross = new Map<string, number>();
  const addLineValue = (orderId: string | undefined | null, price: unknown, quantity: unknown) => {
    if (!orderId) return;
    orderLinesGross.set(
      orderId,
      (orderLinesGross.get(orderId) ?? 0) + (Number(price) || 0) * (Number(quantity) || 0),
    );
  };
  for (const item of orderItems) addLineValue(item.order?.id, item.price, item.quantity);
  for (const line of everyLineOfThoseOrders) {
    if (linesAlreadyFetched.has(line.id)) continue;
    addLineValue(line.orderId, line.price, line.quantity);
  }

  // The shop's refunds, as the orders' own money: what each order was for, minus
  // what netRevenueOf says came back. Summing refundedMinor raw was wrong in the
  // two states where that column is a reservation and not money returned - a
  // refundStatus of "pending" or "manual_pending" holds the order's full total
  // while nothing has gone back yet - and it printed "net of refunds: 100" over
  // "refunds: 100" on an order that had refunded nothing, with every row under it
  // showing no refund. netRevenueOf is the definition the payments summary and the
  // basis-reconciliation spec already use, so the figure and the rows agree.
  const ordersOfTheLines = new Map<string, (typeof orderItems)[number]["order"]>();
  for (const item of orderItems) {
    if (item.order) ordersOfTheLines.set(item.order.id, item.order);
  }
  const refundsFromOrders = [...ordersOfTheLines.values()].reduce((sum, order) => {
    if (!order) return sum;
    // Left out and reported as unattributed instead: netRevenueOf refuses to call
    // such an order revenue at all, so total minus it would read as a refund of
    // the whole order, which is a worse claim than leaving it out of the figure.
    if (markedUnattributed(order) && order.refundedMinor == null) return sum;
    return sum + (Number(order.total ?? 0) - revenueOfBothHomes(order, stateOfRow(order)));
  }, 0);
  const refundsUnattributed = [...ordersOfTheLines.values()].some(
    (order) => Boolean(order) && markedUnattributed(order!) && order!.refundedMinor == null,
  );

  // A line's share of one of its order's figures, as a fraction of the order's
  // line value. Every figure on the card is a share of that value, so an order
  // whose total is not a positive number splits to zero on its own - it is not
  // counted at full value with the whole of it reported as refunded (rows 747
  // and 748). The guard is only for the division: a line worth nothing would
  // divide by zero, and NaN in a sum reads as a total rather than as a fault.
  const shareOfOrder = (
    item: (typeof orderItems)[number],
    valueOf: (order: NonNullable<(typeof orderItems)[number]["order"]>) => number,
  ) => {
    const order = item.order;
    // A line the query returned without its order cannot be placed on one, so it
    // counts for nothing rather than throwing on a missing relation.
    if (!order) return 0;
    const orderLines = orderLinesGross.get(order.id) ?? 0;
    if (!(orderLines > 0)) return 0;
    return Math.max(0, Math.min(1, valueOf(order) / orderLines));
  };

  const productSales = products.map((product) => {
    const items = orderItems.filter((item) => item.productId === product.id);
    const totalSold = items.reduce(
      (sum, item) => sum + (item.quantity || 0),
      0,
    );
    // The line value before refunds but after the coupon, so `gross - refunded`
    // is the net figure the card prints beside it.
    const gross = items.reduce((sum, item) => {
      const line = (item.price || 0) * (item.quantity || 0);
      return sum + line * shareOfOrder(item, (order) => Number(order.total ?? 0));
    }, 0);
    const revenue = items.reduce((sum, item) => {
      const line = (item.price || 0) * (item.quantity || 0);
      return sum + line * shareOfOrder(item, (order) => revenueOfBothHomes(order, stateOfRow(order)));
    }, 0);

    return {
      id: product.id,
      name: product.title,
      totalSold,
      revenue,
      refunded: gross - revenue,
      rating: product.ratings || 0,
      image: product.images[0]?.url,
      category: product.category,
    };
  });

  const sold = productSales.filter((product) => product.totalSold > 0);
  const ranked = sold.sort((a, b) => b.revenue - a.revenue);

  return {
    items: ranked.slice(0, 5),
    totalRevenue: sold.reduce((sum, product) => sum + product.revenue, 0),
    totalSold: sold.reduce((sum, product) => sum + product.totalSold, 0),
    productsWithSales: sold.length,
    refundsTotal: refundsFromOrders,
    refundsUnattributed,
    grossRevenue: sold.reduce((sum, product) => sum + product.revenue + product.refunded, 0),
  };
}
