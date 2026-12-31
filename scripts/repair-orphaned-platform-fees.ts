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

import { classifyFeeRepair, repairFeeShare } from "../apps/order-service/src/utils/platform-fee-repair-write";
import { PrismaClient } from "@prisma/client";
import { planFeeRepair } from "../packages/utils/platform-fee";
// The one test for "is this cash on delivery", shared with the paths that decide whether
// money moved. The order service writes "Cash on Delivery", and a row from an older build
// can say "COD", so a local list of two lowercase rails would match neither and filter
// nothing - which is a fee and a permanent marker written onto an order that never paid one.
import { isCashOnDelivery } from "../packages/utils/payment-method";
import { stripe } from "../apps/order-service/src/controllers/order/shared";
import { syncSellerLedgerForOrder } from "../apps/order-service/src/utils/seller-ledger-write";
import {
  feeRepairSummaryLine,
  feeUnknownWithoutIntentWhere,
  unpricedPopulationLine,
  unpricedRowsOf,
  orphanedFeeWhere,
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
  // Rows whose fee landed with the seller's earning written in the same pass (row 1073), and
  // rows where the fee landed and the earning did not. The second list is the one that must not
  // pass silently: it is an order that reads settled with nobody paid.
  // Counted by outcome, because the four outcomes are four different facts and a summary that
  // adds them together disagrees with its own per-row lines (row 1073).
  let earned = 0;
  let alreadyEarned = 0;
  let waitingForDelivery = 0;
  let nothingToEarn = 0;
  const earnedMissing: Array<{ id: string; why: string }> = [];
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
      // The fee and the seller's earning are one repair (row 1073). The write is guarded on
      // both halves of the same fact the candidate query reads - still unmarked, still zero -
      // so a fee the checkout wrote between the read and the write keeps its number, a row
      // written before the marker column shipped is never overwritten, and a row a later run
      // already repaired is left alone. When the fee does land, the ledger is called for that
      // row in the same pass: the fee alone takes the order out of feeUnknownForShop while the
      // seller's side stays absent, and an order that reads settled with nobody paid is the
      // thing this repair must not produce.
      const repaired = await repairFeeShare({
        orderId: share.id,
        feeMinor: share.feeMinor,
        fundsHeldBy: plan.fundsHeldBy,
        client: prisma,
        sync: (orderId) => syncSellerLedgerForOrder(orderId),
      });
      written += repaired.feeWritten ? 1 : 0;
      if (!repaired.feeWritten) continue;
      // What came of the seller's side, classified rather than read off an empty list: a
      // destination charge and a row the ledger already earned both answer with nothing written
      // and both are complete. Only a named refusal, a dropped movement or a platform row with
      // no earning at all is a miss.
      const outcome = classifyFeeRepair({
        fundsHeldBy: plan.fundsHeldBy,
        isCash: isCashOnDelivery(intentRows.find((row) => row.id === share.id)?.paymentMethod),
        status: intentRows.find((row) => row.id === share.id)?.status,
        deliveryStatus: intentRows.find((row) => row.id === share.id)?.deliveryStatus,
        earning: repaired.earning,
        earningAlreadyHeld: repaired.earningAlreadyHeld,
      });
      if (outcome.outcome === "missing") {
        earnedMissing.push({ id: share.id, why: outcome.reason || "the ledger wrote nothing" });
        console.log(`  ${share.id}: fee recorded, NO earning - ${outcome.reason || "the ledger wrote nothing"}`);
      } else {
        if (outcome.outcome === "earned") earned += 1;
        else if (outcome.outcome === "already-earned") alreadyEarned += 1;
        else if (outcome.outcome === "waiting-for-delivery") waitingForDelivery += 1;
        else nothingToEarn += 1;
        const said = outcome.outcome === "earned"
          ? `earning written (${(repaired.earning?.written ?? []).join(", ")})`
          : outcome.outcome === "already-earned"
            ? "earning already in the ledger"
            : outcome.outcome === "waiting-for-delivery"
              ? "no earning yet: it earns at its delivery transition"
              : "nothing to earn on this row";
        console.log(`  ${share.id}: fee recorded, ${said}`);
      }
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
  const unpriced = unpricedRowsOf(unreached);
  // The line itself is a tested function in the filters module: an operator acts on it, so it
  // does not live in a template string here where a reformat is free.
  console.log(unpricedPopulationLine(unpriced));

  console.log(
    feeRepairSummaryLine({
      repairable,
      unrepairable,
      written,
      earned,
      alreadyEarned,
      waitingForDelivery,
      nothingToEarn,
      declined: declinedAll.length,
      unpriced: unpriced.length,
      apply,
    }),
  );
  if (earnedMissing.length > 0) {
    // Exit 2 for the same reason the declines do: a zero exit must not be readable as "every
    // row this run touched came out with both sides written".
    console.log("Fees recorded with no earning - these orders read settled with nobody paid:");
    for (const row of earnedMissing) console.log(`  ${row.id}: ${row.why}`);
    process.exitCode = 2;
  }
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
    // Alignment with the inventory script's catch, and nothing more: the crash's 1 is a fallback, not an
    // override. No path in this file reaches this line with a 2 already set. The first 2 is at :303 and
    // :305-314 runs after it, so it is the last statement of its arm and not of main - what keeps a 2 out
    // of the catch is that everything after it is a print, and a failed print is delivered as an async
    // `error` event on `process.stdout` rather than as a throw, so `main()` cannot reject from it (measured
    // on Node 22.24: 200,000 lines into `head -1` exits 2 and the catch never runs). The change is here so
    // the two scripts read alike; it fixes nothing in this one, and the row that asked for it says so.
    process.exitCode = process.exitCode ?? 1;
  })
  .finally(() => prisma.$disconnect());
