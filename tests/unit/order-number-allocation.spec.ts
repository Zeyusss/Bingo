// The allocator: one atomic move, a block per checkout, and the failure directions that are
// not allowed.
//
// What this pins is the shape of the move, not the database's behaviour under it - a mocked
// client agrees with anything. `tests/integration/order-number-allocation.spec.ts` is the
// half that runs several checkouts at once against a real replica set and asserts that every
// one of them gets a number and none of them fails.
import {
  OrderNumberCounterMissingError,
  allocateOrderNumbers,
  orderNumberHighWaterMark,
} from "../../apps/order-service/src/utils/order-number";

// The mock takes its arguments explicitly: an inferred `[]` tuple makes `mock.calls[0][0]`
// invalid under the spec type-check, which is a gate separate from the app's.
const counter = (seq: number) => ({
  order_number_counter: {
    update: jest.fn(async (_args: any) => ({ seq })),
    findUnique: jest.fn(async (_args: any) => ({ seq })),
  },
});

it("moves the counter by the number of orders and hands out the block it moved over", async () => {
  const db = counter(1043);
  const numbers = await allocateOrderNumbers(db, 2);

  // One `$inc` by the size of the block, never two moves and never a read-then-write: the
  // atomic operator is what makes two concurrent checkouts safe.
  expect(db.order_number_counter.update).toHaveBeenCalledTimes(1);
  expect(db.order_number_counter.update.mock.calls[0][0]).toEqual({
    where: { id: "order_number" },
    data: { seq: { increment: 2 } },
    select: { seq: true },
  });
  expect(numbers).toEqual(["ORD-1042", "ORD-1043"]);
});

it("hands a single order the number the counter landed on", async () => {
  const numbers = await allocateOrderNumbers(counter(1001), 1);
  expect(numbers).toEqual(["ORD-1001"]);
});

it("refuses a count that is not a whole number of orders", async () => {
  await expect(allocateOrderNumbers(counter(1001), 0)).rejects.toThrow(/whole number of orders/);
  await expect(allocateOrderNumbers(counter(1001), 1.5)).rejects.toThrow(/whole number of orders/);
  await expect(allocateOrderNumbers(counter(1001), -1)).rejects.toThrow(/whole number of orders/);
});

it("names the missing counter rather than writing an order with no number", async () => {
  const db = {
    order_number_counter: {
      update: jest.fn(async () => {
        throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
      }),
    },
  };
  // The checkout transaction fails and rolls back, so no order is written at all: an order
  // without a number is the one outcome the design must make impossible, and a thrown error
  // is how it does that.
  await expect(allocateOrderNumbers(db, 1)).rejects.toBeInstanceOf(OrderNumberCounterMissingError);
});

it("refuses a counter that answers something that is not a sequence", async () => {
  await expect(allocateOrderNumbers(counter(NaN), 1)).rejects.toThrow(/not a sequence/);
  // Below the start: a counter reset to 0 would mint ORD-0, and the sequence does not begin
  // there. Failing is better than writing a number the platform never intended to hand out.
  await expect(allocateOrderNumbers(counter(1), 3)).rejects.toThrow(/not a sequence/);
});

it("reads the high-water mark for the backfill, and null when the counter has never moved", async () => {
  await expect(orderNumberHighWaterMark(counter(1042))).resolves.toBe(1042);
  const empty = { order_number_counter: { findUnique: jest.fn(async () => null) } };
  await expect(orderNumberHighWaterMark(empty)).resolves.toBeNull();
});
