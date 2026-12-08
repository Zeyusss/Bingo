// The repair pass for the seller ledger.
//
// Two states need it. A run that recorded a remittance and then failed to write the
// earning row leaves the seller owed money the wallet does not count; a run that
// flipped an order to refunded and then failed to write the reversal leaves the
// wallet counting money the buyer already has back. Both are derivable from the
// order record alone, which is what makes a sweep possible: the earning row is a
// function of the order, and the writer is idempotent by key, so writing the row a
// second time is a no-op rather than a double payment.
//
// What the sweep cannot derive it reports and does not invent. An earning row for a
// cash order whose remittance is not recorded is the mirror state - money credited
// for cash the platform has no record of receiving - and the route cannot produce
// it, because the claim is written first. It is logged, not repaired: taking a
// seller's money back because a row looks odd is a decision for a person.
import prisma from "@packages/libs/prisma";
import { earningKeyOf } from "@packages/utils/seller-ledger";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { syncSellerLedgerForOrder } from "../utils/seller-ledger-write";

const logger = createLogger("order-service");

export type RepairResult = {
  /** Remitted cash orders whose earning row was missing, and how many were written. */
  missingEarningsFound: number;
  repaired: number;
  /** Orders that say refunded while the wallet still holds the earning, and how many were written. */
  missingReversalsFound: number;
  reversalsWritten: number;
  /** Earning rows on cash orders with no remittance recorded: reported, never rewritten. */
  unremittedEarnings: number;
};

export const repairSellerLedger = async (limit = 200): Promise<RepairResult> => {
  const remitted = await prisma.orders.findMany({
    where: {
      paymentMethod: "Cash on Delivery",
      isDeleted: false,
      // `isSet` rather than a null comparison: a Mongo document that never had the
      // field written is not the same as one holding null, and the remittance route
      // only ever writes the field.
      cashRemittedAt: { isSet: true },
    },
    select: { id: true },
    orderBy: { cashRemittedAt: "asc" },
    take: limit,
  });

  let repaired = 0;
  let missingEarningsFound = 0;
  for (const order of remitted) {
    const row = await prisma.ledger_entries.findFirst({
      where: { idempotencyKey: earningKeyOf(order.id) },
      select: { id: true },
    });
    if (row) continue;
    missingEarningsFound += 1;
    try {
      await syncSellerLedgerForOrder(order.id);
      repaired += 1;
    } catch (error: any) {
      logger.error(
        `[seller-ledger] repair could not write the earning for order ${order.id}: ${error?.message}`,
      );
    }
  }

  // The mirror: a cash order that has an earning row and no remittance recorded.
  const cashOrders = await prisma.orders.findMany({
    where: {
      paymentMethod: "Cash on Delivery",
      isDeleted: false,
      cashRemittedAt: { isSet: false },
    },
    select: { id: true },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
  let unremittedEarnings = 0;
  for (const order of cashOrders) {
    const row = await prisma.ledger_entries.findFirst({
      where: { idempotencyKey: earningKeyOf(order.id) },
      select: { id: true },
    });
    if (!row) continue;
    unremittedEarnings += 1;
    logger.error(
      `[seller-ledger] INCONSISTENT: order ${order.id} has an earning row but no cash remittance recorded. Not rewritten: this needs a person.`,
    );
  }

  // The other caller of this pass: an order that says refunded while the wallet still
  // holds its earning, which is what a run that died between the record write and the
  // sync leaves behind. The writer derives the reversal from the order record, so the
  // sweep can write it. The check is for a reversal row under any key rather than for
  // one key: a movement recorded by any path is recorded, and a second reversal is the
  // one thing this must never write.
  const refunded = await prisma.orders.findMany({
    where: { refundStatus: "refunded", isDeleted: false },
    select: { id: true },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  let missingReversalsFound = 0;
  let reversalsWritten = 0;
  for (const order of refunded) {
    const earning = await prisma.ledger_entries.findFirst({
      where: { idempotencyKey: earningKeyOf(order.id) },
      select: { id: true },
    });
    if (!earning) continue;
    const reversal = await prisma.ledger_entries.findFirst({
      where: { orderId: order.id, entryType: "sale_reversal" },
      select: { id: true },
    });
    if (reversal) continue;
    missingReversalsFound += 1;
    try {
      await syncSellerLedgerForOrder(order.id);
      reversalsWritten += 1;
    } catch (error: any) {
      logger.error(
        `[seller-ledger] repair could not write the reversal for order ${order.id}: ${error?.message}`,
      );
    }
  }

  if (missingEarningsFound || unremittedEarnings || missingReversalsFound) {
    logger.info(
      `[seller-ledger] repair pass: ${missingEarningsFound} missing earning row(s) found, ${repaired} written, ${missingReversalsFound} missing reversal(s) found, ${reversalsWritten} written, ${unremittedEarnings} unremitted earning(s) reported`,
    );
  }
  return { missingEarningsFound, repaired, missingReversalsFound, reversalsWritten, unremittedEarnings };
};
