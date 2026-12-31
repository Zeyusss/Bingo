// Row 4394: the release arm's terminal guard - no order's settled entries name the refund that
// failed - used to leave a warning in the log and nothing else, so "a person has to find it by the
// payment and the amount" meant somebody reading a log line.
//
// The fact it records is about the ORDER: the order on that payment counts settled money its own
// entries do not explain. That condition is the case here as much as the write is - a row written on
// an order whose books balance would be a false row in a family whose whole value is that its rows
// are true.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

const recorded: any[] = [];
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  __esModule: true,
  recordOrderEventOnly: jest.fn(async (db: any, event: any) => {
    recorded.push({ db, event });
    return { count: 1, seq: 9 };
  }),
  recordOrderEventIn: jest.fn(async () => ({ count: 1, seq: 9 })),
  orderEventKey: jest.fn((event: any) => `${event.kind}:${event.orderId}:${event.discriminator ?? ""}`),
}));

import { recordSettledMarkerUnexplained } from "../../apps/order-service/src/utils/order-refund-record";

const makeDb = (row: Record<string, unknown> | null) => {
  const tx = { orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
  return {
    orders: { findFirst: jest.fn().mockResolvedValue(row) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
    tx,
  };
};

// The order the payment carries: its settled figure is what the money row says, and its movements are
// what the entries can account for.
const order = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  refundSettledMinor: 30_000,
  refundSettledMovements: [
    { refundId: null, amountMinor: 30_000, landedMinor: 20_000, paymentIntentId: "pi_1", driftKey: null },
  ],
  ...over,
});

const run = (db: any, over: Record<string, unknown> = {}) =>
  recordSettledMarkerUnexplained(db, {
    refundId: "re_1",
    paymentIntentId: "pi_1",
    // No amount is passed: the function reads the order's own figures and computes the excess, so a
    // refund amount here would be a parameter nothing reads (row 4394's unread check).
    ...over,
  });

beforeEach(() => {
  recorded.length = 0;
});

it("writes the refusal on the order whose settled figure its entries do not explain", async () => {
  const db = makeDb(order());
  expect(await run(db)).toBe(true);

  expect(recorded).toHaveLength(1);
  const { event, db: tx } = recorded[0];
  expect(tx).toBe(db.tx);
  expect(event.kind).toBe("refund_record_refused");
  expect(event.orderId).toBe("order-1");
  // The refund, not the cause: the key is kind + order + discriminator, so a second unexplained
  // refund on this order appends its own row instead of finding this one and adding nothing.
  expect(event.discriminator).toBe("stripe:re_1:settled-marker-unexplained");
  expect(event.data).toMatchObject({
    // The EXCESS, not the refund's amount: 30 000 settled against 20 000 the entries explain is
    // 10 000 the order is wrong by, and that is the figure the sentence tells a person to remove.
    amountMinor: 10_000,
    // Not "refunded": this arm is reached only when the provider's refund failed, and the outcome is
    // what an admin acts on. The sentence and the data have to say the same thing.
    refundOutcome: "failed",
    reason: "settled_marker_unexplained",
    refundId: "re_1",
    paymentIntentId: "pi_1",
    refusedStatus: null,
  });
  // No candidates: the person is not choosing between entries that exist, the fact is that none does.
  expect(event.data).not.toHaveProperty("candidates");
});

it("writes nothing when the order's entries already account for its settled figure", async () => {
  const db = makeDb(order({ refundSettledMinor: 20_000 }));
  expect(await run(db)).toBe(false);
  expect(recorded).toHaveLength(0);
  expect(db.$transaction).not.toHaveBeenCalled();
});

it("writes nothing when no order carries the payment, which is a different fact", async () => {
  const db = makeDb(null);
  expect(await run(db)).toBe(false);
  expect(recorded).toHaveLength(0);
});

it("writes nothing when the refund names no payment", async () => {
  const db = makeDb(order());
  expect(await run(db, { paymentIntentId: null })).toBe(false);
  expect(db.orders.findFirst).not.toHaveBeenCalled();
  expect(recorded).toHaveLength(0);
});

it("keys the row on the refund, so a second unexplained refund on the same order leaves its own trace", async () => {
  const db = makeDb(order());
  await run(db, { refundId: "re_1" });
  await run(db, { refundId: "re_2" });

  expect(recorded.map((entry) => entry.event.discriminator)).toEqual([
    "stripe:re_1:settled-marker-unexplained",
    "stripe:re_2:settled-marker-unexplained",
  ]);
});
