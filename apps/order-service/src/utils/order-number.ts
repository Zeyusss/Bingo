// The one allocator of `orders.orderNumber`.
//
// The counter is a single document (`order_number_counter`, `_id: "order_number"`) moved
// with one `$inc`. That is what makes the sequence safe under concurrency: a single
// document updated by an atomic operator cannot hand two readers the same mark, whatever
// they do around it. It is deliberately not "read the highest number, add one, write it":
// two checkouts in the same millisecond both read the same highest and both write the same
// next, and the second one either loses (an order with no number) or duplicates (two
// buyers holding ORD-1042).
//
// It is called INSIDE the transaction that creates the orders
// (controllers/order/payment.ts, placeOrders). Two properties follow, and they are the
// whole design:
//
//   - A checkout that fails after the allocation rolls the move back with it, so a number
//     is never burned by a checkout that did not happen.
//   - The order rows and the counter commit together or neither does, so an order cannot
//     be written with a number the counter does not know about, and cannot be written
//     without one.
//
// The cost, named rather than discovered: every checkout writes the same document, so two
// checkouts that overlap collide on it and one of them is retried by the transaction's own
// write-conflict loop (payment.ts retries ten times, then answers 409). At this scale
// that is a retry, not a queue; the test that says so against a real replica set is
// tests/integration/order-number-allocation.spec.ts, which runs several checkouts at once
// and asserts that every one of them gets a number and none of them fails.
//
// If that ever stops being true, the fix is to move the increment OUT of the transaction
// (allocate, then create), which removes the collision and turns gaps on - an abandoned
// checkout leaving a hole in the sequence. A gap is a cosmetic cost; a duplicate and a
// numberless order are the two outcomes this file exists to make impossible.
import {
  ORDER_NUMBER_COUNTER_ID,
  ORDER_NUMBER_START,
  formatOrderNumber,
} from "@packages/utils/order-number";

/** The counter row is missing: the deploy has not seeded it and the boot check did not run. */
export class OrderNumberCounterMissingError extends Error {
  constructor(cause?: unknown) {
    super(
      `order_number_counter/${ORDER_NUMBER_COUNTER_ID} is missing, so no order can be given a number. The deploy seeds it with \`node scripts/create-order-number-index.mjs\` and the service asserts it at boot (utils/order-number-index.ts); a checkout that reaches here is running against a database neither of them has touched.`,
      { cause },
    );
    this.name = "OrderNumberCounterMissingError";
  }
}

const isMissingRow = (error: any): boolean =>
  error?.code === "P2025" ||
  /no record was found|record to update not found/i.test(String(error?.message ?? ""));

/**
 * Move the sequence by `count` and return the numbers it handed out, in order.
 *
 * `db` is the transaction client, not `prisma`: the caller passes `tx` so the move and the
 * order rows share one transaction. Passing the global client would work and would break
 * the property this file is for.
 */
export const allocateOrderNumbers = async (
  db: any,
  count: number,
): Promise<string[]> => {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(
      `allocateOrderNumbers needs a whole number of orders of at least 1, got ${String(count)}. A checkout allocates one number per shop's order.`,
    );
  }

  let last: number;
  try {
    const moved = await db.order_number_counter.update({
      where: { id: ORDER_NUMBER_COUNTER_ID },
      data: { seq: { increment: count } },
      select: { seq: true },
    });
    last = Number(moved?.seq);
  } catch (error) {
    if (isMissingRow(error)) throw new OrderNumberCounterMissingError(error);
    throw error;
  }

  const first = last - count + 1;
  // A counter that answers something other than a whole number is a counter that would
  // mint a label nobody can read. Fail the checkout rather than write ORD-NaN.
  if (!Number.isSafeInteger(first) || first < ORDER_NUMBER_START) {
    throw new Error(
      `order_number_counter/${ORDER_NUMBER_COUNTER_ID} answered ${String(last)} after a move of ${count}; that is not a sequence that can be handed out. Nothing was written.`,
    );
  }

  return Array.from({ length: count }, (_, index) => formatOrderNumber(first + index));
};

/**
 * The highest number handed out so far, or null when the counter has never moved.
 *
 * Read by the backfill, which needs to know where the sequence stands before it assigns
 * numbers to old orders. Not used by the checkout path, which only ever moves it.
 */
export const orderNumberHighWaterMark = async (db: any): Promise<number | null> => {
  const row = await db.order_number_counter.findUnique({
    where: { id: ORDER_NUMBER_COUNTER_ID },
    select: { seq: true },
  });
  const seq = Number(row?.seq);
  return Number.isSafeInteger(seq) ? seq : null;
};
