// An unattributed refund is a fact about a PAYMENT, and it is stored on the payment row
// (`payment_drifts`). The order rows are still stamped as well while the writer fans out to both,
// so during the migration a reader that only looks at the order column is not wrong - it is
// incomplete: it misses a drift whose payment row exists but whose order stamp has not landed, and
// it will go blind the moment the fan-out stops.
//
// These two functions are how a reader asks the payment instead. The first reads the uncleared
// drifts once per query; the second folds them onto the rows it just read, so every caller keeps
// handing `netRevenueOf` and the pricing helpers the shape they already take.
//
// The date folded on is the drift's own `stampedAt`, not a substitute for one: a reader that only
// asks "is this set" gets the right answer, and a reader that prints the date prints the moment the
// webhook could not place the money, which is the true one.

import { unset } from "../libs/mongo/unset";

/**
 * The rows that carry no clearance.
 *
 * Two arms because the column is optional and Prisma on Mongo does not match a null literal against
 * a field that was never written (packages/libs/mongo/unset.ts): a drift stamped by the webhook has
 * no `clearedAt` at all, so `{ clearedAt: null }` alone matches nothing and every reader of this
 * table would answer "no drift" over a table full of them. Spelled once so the four readers cannot
 * each get it half right.
 */
export const unclearedDriftWhere = () => unset("clearedAt");

/** The uncleared drifts, keyed by the payment they are about, with the moment they were stamped. */
export const readPaymentDrifts = async (client: any): Promise<Map<string, Date>> => {
  const rows = await client.payment_drifts.findMany({
    where: unclearedDriftWhere(),
    select: { paymentIntentId: true, stampedAt: true },
  });
  return new Map(rows.map((row: any) => [row.paymentIntentId, row.stampedAt]));
};

/**
 * The rows, with `refundUnattributedAt` set on every order whose payment carries an uncleared drift.
 *
 * Only ever sets the field, never clears it: an order row that carries its own stamp keeps it, so a
 * reader cannot lose a mark by asking the payment as well. Returns the array untouched when nothing
 * is drifted, which is the common case and the reason this is cheap.
 */
export const withPaymentDrift = <
  T extends { paymentIntentId?: string | null; refundUnattributedAt?: Date | string | null },
>(
  orders: T[],
  drifts: Map<string, Date>,
): T[] => {
  if (drifts.size === 0) return orders;
  return orders.map((order) => {
    if (order.refundUnattributedAt) return order;
    const stampedAt = order.paymentIntentId ? drifts.get(order.paymentIntentId) : undefined;
    return stampedAt ? { ...order, refundUnattributedAt: stampedAt } : order;
  });
};

/**
 * The stamp for one payment, or null when it carries no uncleared drift.
 *
 * For the routes that already hold an order and must not price anything while its payment is
 * drifted: the order row's own column is a copy, and a payment-only drift is the state the fan-out
 * cannot reach. Reads through the client it is given, so a caller inside a transaction passes `tx`
 * and sees what that transaction has written.
 */
export const driftStampFor = async (
  client: any,
  paymentIntentId?: string | null,
): Promise<Date | null> => {
  if (!paymentIntentId) return null;
  const row = await client.payment_drifts.findUnique({
    where: { paymentIntentId },
    select: { clearedAt: true, stampedAt: true },
  });
  return row && !row.clearedAt ? row.stampedAt : null;
};
