#!/usr/bin/env -S npx ts-node
/// <reference types="node" />
// One-time repair: record a dispute's opening on the order log, for the disputes that are on
// the row and nowhere on the log.
//
// `chargeback_disputes` carries the dispute, the orders carry the stamp, and `order_events`
// is supposed to carry the opening. Two populations reach a row without one: every dispute
// recorded before that arm had a writer (0025), and a write that landed the dispute row
// without its event. Nothing in the tree repairs either. The closed-dispute sweep only
// re-applies a decided dispute to the orders of its payment, the dispute-stamp sweep writes
// the order's loss stamp and never the log, and the replay compares status, deliveryStatus
// and refundSettledMinor only - so a dispute present on the columns and absent from the log
// is invisible to every check there is.
//
//   npx ts-node -r tsconfig-paths/register scripts/backfill-chargeback-opens.ts
//   npx ts-node -r tsconfig-paths/register scripts/backfill-chargeback-opens.ts --apply
//
// Report-only is the default: a script that writes to the money path does not write because
// someone ran it to look. The plan is printed in full - the count by state first, because a
// backfill whose target population is empty is a different object from one that repairs
// history, and the body should say which it is.
//
// An event dated before the row's own stamp is safe to append here, and that is the whole of why
// this script can run at all: `recordOrderEventIn` keeps `lastEventAt` at the later of the row's
// stamp and the event's own time, so recording a dispute that opened in 2025 onto an order that
// moved in 2026 cannot move the order's clock backwards. Before that writer fix the same run set
// the column a year back on every such row, which is the defect the drive found.
//
// What it writes, and only this: one `chargeback_opened` event per dispute that has none,
// through `recordOrderEventIn` - the same writer the webhook uses - keyed
// `chargeback_opened:<orderId>:dispute:<disputeId>`, dated from the dispute row's own
// `openedAt` and carrying the provider's amount only when the provider gave one. The key is
// unique in the schema, so the second run writes nothing; the run proves it by planning
// again after applying and asserting that the second plan is empty.
//
// What it deliberately does not do:
//   - It does not repair the money. A won dispute on an order whose refund state the dispute
//     overwrote still does not hand the refund back: the win's claim requires the order to
//     have been stamped `refundStatus: "disputed"` when the dispute opened, and an order that
//     already carried a queued or decided refund is refused that arm. This script records
//     the opening; it does not make a win reach an order the win cannot reach. That gap is
//     still open and belongs to its own row.
//   - It does not write a closed event. `chargeback_won` and `chargeback_lost` have their own
//     writers and their own repair sweep; an opening is the only fact missing here.
//   - It writes no business column. It does append one event per repaired order, and appending
//     goes through `recordOrderEventIn`, the writer every other order fact uses - so the order row
//     moves with it: the projection, the version and the last-event stamp, exactly as they move on
//     any other append. What the pass does not do is move a money column, put a fact on the log
//     the columns deny, or record a closed event.
//   - It does not repair a row whose order shows no dispute at all, or one whose order is
//     soft-deleted. Both are printed and counted rather than written, because an event there
//     is a fact nothing reads or a fact the columns deny.
//
// Exit: 0 when every row was either planned or already on the log, 2 when any row was
// declined and needs a person.

import { PrismaClient } from "@prisma/client";
import { recordOrderEventIn } from "../apps/order-service/src/utils/order-events";
import type { DisputeRow, OrderRow } from "./lib/chargeback-open-backfill";
import {
  openDiscriminator,
  openEventKey,
  planChargebackOpens,
} from "./lib/chargeback-open-backfill";

const apply = process.argv.includes("--apply");
const prisma = new PrismaClient();

const line = (label: string, value: number | string) => `  ${label.padEnd(34)} ${value}`;

// Everything the plan decides on, read from the store. Called once to plan and again after
// applying: the second plan has to be built from a fresh read, or it proves the key is unique
// without saying what the store holds now.
const readState = async () => {
  const disputes: DisputeRow[] = await prisma.chargeback_disputes.findMany({
    select: {
      orderId: true,
      disputeId: true,
      state: true,
      openedAt: true,
      providerAmountMinor: true,
    },
    orderBy: { openedAt: "asc" },
  });

  const orderIds = [...new Set(disputes.map((dispute) => dispute.orderId))];
  const orders: OrderRow[] = await prisma.orders.findMany({
    where: { id: { in: orderIds } },
    select: { id: true, refundStatus: true, chargebackLostAt: true, deletedAt: true },
  });

  // Every opening the log already has, by key. Read by kind rather than by a list of keys:
  // the set is bounded by the disputes this script walks, and a list of a few thousand keys
  // in one `in` is a query shaped by the size of the table.
  const logged = await prisma.order_events.findMany({
    where: { kind: "chargeback_opened" },
    select: { idempotencyKey: true },
  });

  return {
    disputes,
    orders: new Map(orders.map((order) => [order.id, order])),
    logged,
    existingKeys: new Set(logged.map((event) => event.idempotencyKey)),
  };
};

const main = async (): Promise<number> => {
  const first = await readState();
  const { disputes, logged } = first;
  const plan = planChargebackOpens(first);

  console.log(`chargeback openings: ${disputes.length} dispute row(s), ${logged.length} opening(s) on the log`);
  console.log(`plan: ${plan.planned.length} to write`);
  for (const [state, count] of Object.entries(plan.byState).sort()) {
    console.log(line(`  by state: ${state}`, count));
  }
  console.log(line("already on the log", plan.alreadyOpen.length));
  console.log(line("no order row", plan.noOrder.length));
  console.log(line("soft-deleted order", plan.deletedOrder.length));
  console.log(line("order shows no dispute", plan.columnsSilent.length));

  for (const row of plan.planned) {
    const amount = row.amountMinor == null ? "amount not given" : `${row.amountMinor} minor`;
    console.log(`  would write ${row.key} (${row.state ?? "no state"}, ${amount}, at ${row.at?.toISOString() ?? "no clock"})`);
  }
  for (const row of plan.columnsSilent) {
    console.log(`  declined, the order records no dispute: ${openEventKey(row)}`);
  }
  for (const row of plan.noOrder) {
    console.log(`  declined, no order row: ${openEventKey(row)}`);
  }
  for (const row of plan.deletedOrder) {
    console.log(`  declined, the order is soft-deleted: ${openEventKey(row)}`);
  }

  if (!apply) {
    console.log("\ndry run: nothing was written. Re-run with --apply to record these openings.");
    return plan.noOrder.length + plan.deletedOrder.length + plan.columnsSilent.length > 0 ? 2 : 0;
  }

  let written = 0;
  for (const row of plan.planned) {
    const event = {
      orderId: row.orderId,
      kind: "chargeback_opened" as const,
      actorType: "provider" as const,
      discriminator: openDiscriminator(row.disputeId),
      ...(row.at ? { at: row.at } : {}),
      data: {
        disputeId: row.disputeId,
        ...(row.amountMinor == null ? {} : { amountMinor: row.amountMinor }),
      },
    };
    const result = await recordOrderEventIn(prisma, event, {
      where: { id: row.orderId },
      data: {},
    });
    written += result.count;
  }
  console.log(`\napplied: ${written} opening(s) written`);

  // The second plan, from a second read of the store rather than from the arrays the first plan
  // used: a plan built from pre-write arrays would prove the key is unique and nothing about what
  // a fresh read finds. The key is unique, so a plan that is not empty here is a repair that can
  // double-write.
  const second = planChargebackOpens(await readState());
  console.log(`second plan: ${second.planned.length} to write`);
  if (second.planned.length !== 0) {
    for (const row of second.planned) console.log(`  still planned: ${row.key}`);
    return 1;
  }
  return plan.noOrder.length + plan.deletedOrder.length + plan.columnsSilent.length > 0 ? 2 : 0;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    await prisma.$disconnect();
    console.error(error);
    process.exit(1);
  });
