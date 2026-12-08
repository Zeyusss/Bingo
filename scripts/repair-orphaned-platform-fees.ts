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
// Usage:
//   npx ts-node scripts/repair-orphaned-platform-fees.ts              # report only (default)
//   npx ts-node scripts/repair-orphaned-platform-fees.ts --apply      # write
//   npx ts-node scripts/repair-orphaned-platform-fees.ts --session <id> --apply
//
// Report-only is the default: a script that writes a money column does not write because
// someone ran it to look. Every write is guarded on the marker still being null, so a row
// repaired, completed or written by the checkout between the read and the write is left
// alone, and a second run writes nothing.

import { PrismaClient } from "@prisma/client";
import { planFeeRepair } from "../packages/utils/platform-fee";
import { stripe } from "../apps/order-service/src/controllers/order/shared";

const prisma = new PrismaClient();
const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const sessionArg = argv.includes("--session") ? argv[argv.indexOf("--session") + 1] : null;

// The rails that take no platform fee at all: cash never reaches a card intent, so a cash
// order with no marker is not orphaned, it is a cash order.
const CASH_RAILS = ["cod", "cash_on_delivery"];

type Row = {
  id: string;
  sessionId: string | null;
  total: number | null;
  discountAmount: number | null;
  paymentMethod: string | null;
  paymentIntentId: string | null;
};

const main = async () => {
  const rows = (await prisma.orders.findMany({
    where: {
      platformFeeRecordedAt: null,
      paymentIntentId: { not: null },
      isDeleted: false,
      ...(sessionArg ? { sessionId: sessionArg } : {}),
    },
    select: {
      id: true,
      sessionId: true,
      total: true,
      discountAmount: true,
      paymentMethod: true,
      paymentIntentId: true,
    },
    orderBy: { id: "asc" },
  })) as Row[];

  const candidates = rows.filter(
    (row) => !CASH_RAILS.includes(String(row.paymentMethod ?? "").toLowerCase()),
  );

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

  for (const [intentId, intentRows] of byIntent) {
    let intent;
    try {
      intent = await stripe.paymentIntents.retrieve(intentId);
    } catch (error: any) {
      unrepairable += 1;
      console.log(`  ${intentId}: could not read the intent (${error?.message}); left alone`);
      continue;
    }

    // The whole session's rows, not just the unmarked ones: the fee is split across the
    // session, and the orders that did get their share are part of the denominator.
    const sessionId = intentRows[0]?.sessionId ?? null;
    const sessionRows = sessionId
      ? ((await prisma.orders.findMany({
          where: { sessionId, isDeleted: false },
          select: { id: true, total: true, discountAmount: true },
          orderBy: { id: "asc" },
        })) as Array<{ id: string; total: number | null; discountAmount: number | null }>)
      : intentRows.map((row) => ({ id: row.id, total: row.total, discountAmount: row.discountAmount }));

    // The pre-coupon total is what the fee was taken from. The checkout's own session value
    // is gone by now (the redis session expires), so it is rebuilt from the orders, which is
    // the same denominator splitSessionFee falls back to.
    const preCouponTotal =
      sessionRows.reduce(
        (sum, row) => sum + Number(row.total ?? 0) + Number(row.discountAmount ?? 0),
        0,
      ) || 0;

    const plan = planFeeRepair(intent as any, sessionRows, preCouponTotal);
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

    if (!apply) continue;
    for (const share of shares) {
      // Guarded on the marker, so this never overwrites a fee the checkout wrote and never
      // prices an order that a later run already repaired.
      const result = await prisma.orders.updateMany({
        where: { id: share.id, platformFeeRecordedAt: null },
        data: {
          platformFeeMinor: share.feeMinor,
          platformFeeRecordedAt: new Date(),
          fundsHeldBy: plan.fundsHeldBy,
        },
      });
      written += result.count;
    }
  }

  console.log(
    `Repairable ${repairable}, unrepairable ${unrepairable}, rows written ${written}` +
      (apply ? "" : " (nothing written: report only)"),
  );
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
