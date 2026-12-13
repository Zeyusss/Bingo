#!/usr/bin/env -S npx ts-node
// One-time repair: record the platform's fee on card orders whose charge went through and
// whose fee never landed.
//
// The checkout writes the fee, its marker and fundsHeldBy in one update per order, and when
// that write fails the buyer still pays: the intent carries the fee, the order keeps
// platformFeeMinor 0 with no marker, and feeUnknownForShop leaves the shop's earning out
// rather than crediting it the whole order. The log line names the orders and the intent;
// this turns that line into a repair.
//
// The intent is the authority, and the same precedence the checkout uses: an application
// fee Stripe actually took wins, then the metadata stamped when the charge moved onto the
// platform's own account. An intent carrying neither is not repairable here and is
// reported rather than guessed at. fundsHeldBy comes from the same read, because a
// destination charge paid the seller at capture and the wallet must not count that money.
//
// The split is packages/utils/platform-fee's splitSessionFee, the same function the
// checkout writes with, so a repaired row cannot disagree with a row written live.
//
// Usage (the repo's path aliases need the register hook, or the import of the shared
// stripe client fails on the first line):
//   npx ts-node -r tsconfig-paths/register scripts/repair-orphaned-platform-fees.ts
//   npx ts-node -r tsconfig-paths/register scripts/repair-orphaned-platform-fees.ts --apply
//   npx ts-node -r tsconfig-paths/register scripts/repair-orphaned-platform-fees.ts --session <id> --apply
//
// The repair refuses a row it would strand. The fee is the only thing this script writes, and
// the seller's earning is written by the ledger, whose card arm reaches deliveries inside
// CARD_EARNING_WINDOW_DAYS only. Recording the fee on a card order delivered before that window
// takes the order out of feeUnknownForShop - the one report that names it - while the earning
// still does not exist, so the money would appear in no figure at all. Those rows are declined
// here, printed with the reason, and never written; the run exits 2 when any row was declined.
// See feeRepairRefusal in platform-fee-repair-filters for the condition and why it is a refusal.
//
// The other half is the population no intent can price, and it is printed for the same reason
// the rest of this file exists: the fee-unknown rows are counted into the seller's wallet
// (feeUnknownForShop) and nothing else reads them, so before this the only person who saw one was
// the seller reading their own wallet - who cannot price it either. A row with no intent is one
// this script cannot plan at all, because the intent is where the fee comes from and the order
// total is not it. So the run ends by naming them: the tool a person runs for fees says which
// rows need that person's judgement instead of walking past them.
//
// Report-only is the default: a script that writes a money column does not write because
// someone ran it to look. Every write is guarded on the marker still being null and the stored fee
// still being zero, so a row repaired, completed or written by the checkout between the read
// and the write is left alone, a row written before the marker column shipped is never
// overwritten, and a second run writes nothing.

import { PrismaClient } from "@prisma/client";
import { planFeeRepair } from "../packages/utils/platform-fee";
// The one test for "is this cash on delivery", shared with the paths that decide whether
// money moved. The order service writes "Cash on Delivery", and a row from an older build
// can say "COD", so a local list of two lowercase rails would match neither and filter
// nothing - which is a fee and a permanent marker written onto an order that never paid one.
import { isCashOnDelivery } from "../packages/utils/payment-method";
import { stripe } from "../apps/order-service/src/controllers/order/shared";
import {
  feeUnknownWithoutIntentWhere,
  orphanedFeeWhere,
  orphanedFeeWriteWhere,
  sessionSplitRowsWhere,
  splitFeeRepairWrites,
} from "../apps/order-service/src/utils/platform-fee-repair-filters";

const prisma = new PrismaClient();
const argv = process.argv.slice(2);
const apply = argv.includes("--apply");

const readSessionArg = (): string | null => {
  const index = argv.indexOf("--session");
  if (index === -1) return null;
  const value = argv[index + 1];
  // A money script that loses its filter runs on every order in the database. --session
  // with no id after it, or with another flag there instead, is a mistake to refuse rather
  // than a reason to widen.
  if (!value || value.startsWith("--")) {
    console.error("--session needs a session id. Refusing to run without the filter you asked for.");
    process.exit(1);
  }
  return value;
};
const sessionArg = readSessionArg();

type Row = {
  id: string;
  sessionId: string | null;
  total: number | null;
  discountAmount: number | null;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  // Read for the refusal below: whether the order is delivered, and when. The card sweep dates
  // its window from deliveredAt, so a row the repair cannot date is a row it cannot show to be
  // inside the sweep's reach.
  status: string | null;
  deliveryStatus: string | null;
  deliveredAt: Date | null;
};

const main = async () => {
  const rows = (await prisma.orders.findMany({
    where: orphanedFeeWhere(sessionArg) as any,
    select: {
      id: true,
      sessionId: true,
      total: true,
      discountAmount: true,
      paymentMethod: true,
      paymentIntentId: true,
      status: true,
      deliveryStatus: true,
      deliveredAt: true,
    },
    orderBy: { id: "asc" },
  })) as Row[];

  const candidates = rows.filter((row) => !isCashOnDelivery(row.paymentMethod));

  const byIntent = new Map<string, Row[]>();
  for (const row of candidates) {
    const key = row.paymentIntentId as string;
    byIntent.set(key, [...(byIntent.get(key) ?? []), row]);
  }

  console.log(
    `${candidates.length} order(s) on ${byIntent.size} intent(s) carry no recorded fee. ` +
      (apply ? "Writing." : "Report only: nothing will be written. Pass --apply to write."),
  );

  let repairable = 0;
  let unrepairable = 0;
  let written = 0;
  const declinedAll: Array<{ id: string; reason: string }> = [];

  for (const [intentId, intentRows] of byIntent) {
    let intent;
    try {
      intent = await stripe.paymentIntents.retrieve(intentId);
    } catch (error: any) {
      unrepairable += 1;
      console.log(`  ${intentId}: could not read the intent (${error?.message}); left alone`);
      continue;
    }

    // The split's population is the session's rows with no recorded fee plus the session's rows
    // that already carry this intent (sessionSplitRowsWhere says why). It is a denominator only:
    // what gets written is still `intentRows`, each guarded by orphanedFeeWriteWhere.
    const sessionId = intentRows[0]?.sessionId ?? null;
    const splitRows = sessionId
      ? ((await prisma.orders.findMany({
          where: sessionSplitRowsWhere(sessionId, intentId) as any,
          select: { id: true, total: true, discountAmount: true },
          orderBy: { id: "asc" },
        })) as Array<{ id: string; total: number | null; discountAmount: number | null }>)
      : intentRows.map((row) => ({ id: row.id, total: row.total, discountAmount: row.discountAmount }));

    // The pre-coupon total is what the fee was taken from. The checkout's own session value
    // is gone by now (the redis session expires), so it is rebuilt from the orders, which is
    // the same denominator splitSessionFee falls back to.
    const preCouponTotal =
      splitRows.reduce(
        (sum, row) => sum + Number(row.total ?? 0) + Number(row.discountAmount ?? 0),
        0,
      ) || 0;

    const plan = planFeeRepair(intent as any, splitRows, preCouponTotal);
    if (!plan.ok) {
      unrepairable += 1;
      console.log(
        `  ${intentId}: carries no application fee and no stamped fee, so there is nothing to ` +
          `record. Order(s) ${intentRows.map((row) => row.id).join(", ")} stay unknown.`,
      );
      continue;
    }

    repairable += 1;
    const target = new Set(intentRows.map((row) => row.id));
    const shares = plan.shares.filter((share) => target.has(share.id));
    console.log(
      `  ${intentId}: fee ${plan.feeMinor} from ${plan.source}, funds held by ${plan.fundsHeldBy}, ` +
        `shares ${shares.map((share) => `${share.id}=${share.feeMinor}`).join(" ")}`,
    );

    // The refusal is decided and printed whether or not --apply was passed: a report run that
    // stays silent about the rows it would decline is how someone reads "repairable" as "safe".
    const { writes, declined } = splitFeeRepairWrites({
      shares,
      fundsHeldBy: plan.fundsHeldBy,
      rows: intentRows,
    });
    for (const decline of declined) {
      declinedAll.push(decline);
      console.log(`  ${decline.id}: declined, fee not recorded - ${decline.reason}`);
    }

    if (!apply) continue;
    for (const share of writes) {
      // Guarded on both halves of the same fact the candidate query reads: still unmarked,
      // still zero. A fee the checkout wrote between the read and the write keeps its
      // number, a row written before the marker column shipped is never overwritten, and a
      // row a later run already repaired is left alone.
      const result = await prisma.orders.updateMany({
        where: orphanedFeeWriteWhere(share.id) as any,
        data: {
          platformFeeMinor: share.feeMinor,
          platformFeeRecordedAt: new Date(),
          fundsHeldBy: plan.fundsHeldBy,
        },
      });
      written += result.count;
    }
  }

  // The rows no intent can price. orphanedFeeWhere requires an intent because the intent is
  // where the fee is read from (planFeeRepair: application_fee_amount, then the stamped
  // metadata, and a refusal otherwise), so a paid row that never carried one matches nothing
  // above and would leave this run silent about it. Cash on delivery is dropped for the same
  // reason the candidates are: it never had a fee to record, so without that filter it would be
  // the bulk of this list. Nothing here is written - the amount for one of these rows exists
  // nowhere in the database, so each one is a person's to price.
  const unreached = (await prisma.orders.findMany({
    where: feeUnknownWithoutIntentWhere(sessionArg) as any,
    select: { id: true, shopId: true, total: true, paymentMethod: true, createdAt: true },
    orderBy: { id: "asc" },
  })) as Array<{
    id: string;
    // On the row already, so naming the shop costs no join. The person reading twenty ids has
    // to know who to ask, and a population with no shop scope is unreadable without it.
    shopId: string | null;
    total: number | null;
    paymentMethod: string | null;
    createdAt: Date | null;
  }>;
  const unpriced = unreached.filter((row) => !isCashOnDelivery(row.paymentMethod));
  if (unpriced.length === 0) {
    console.log("No paid order carries a missing fee with no intent: nothing to price by hand.");
  } else {
    const named = unpriced.slice(0, 20).map(
      (row) =>
        `${row.id} (shop ${row.shopId ?? "unknown"}, ${row.total ?? "no total"} on ${
          row.createdAt ? row.createdAt.toISOString().slice(0, 10) : "no date"
        })`,
    );
    console.log(
      `${unpriced.length} paid order(s) carry no recorded fee and no payment intent, so no intent ` +
        `holds their fee and this run cannot plan them: ${named.join(", ")}` +
        (unpriced.length > named.length ? `, and ${unpriced.length - named.length} more` : "") +
        ". The seller's wallet counts each one as an unknown fee until someone records what it " +
        "was, and the order total does not answer it - each row needs a person to price it.",
    );
  }

  console.log(
    `Repairable ${repairable}, unrepairable ${unrepairable}, rows written ${written}, ` +
      `rows declined ${declinedAll.length}, rows unpriced without an intent ${unpriced.length}` +
      (apply ? "" : " (nothing written: report only)"),
  );
  if (declinedAll.length > 0) {
    // Not a crash: exit 2 says the run declined rows and left their fees unrecorded, so a
    // caller cannot read a zero exit as "every candidate was repaired".
    console.log(
      "Declined rows keep their unknown fee on purpose: the ledger sweep can no longer write " +
        "their earning, and recording the fee would remove them from feeUnknownForShop.",
    );
    for (const decline of declinedAll) console.log(`  ${decline.id}: ${decline.reason}`);
    process.exitCode = 2;
  }
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
