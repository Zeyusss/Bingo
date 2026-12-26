// The unidentified movement: money the provider says came back that this order counts but cannot
// prove is this refund's. The release refuses rather than guess, which is the right direction - the
// money stays counted and nothing is taken off the wrong entry - but until now the only trace was
// the warning the webhook logs, so "a person decides" meant somebody reads a log line.
//
// The fact goes on the order's own log, where the admin order screen already reads refusals: the
// kind is the refusal kind (the record was refused) and `reason` is what makes this a different
// fact from a close that found the refund settled elsewhere. The page owns the words.
//
// The case that matters most is the second one. `alreadyRecorded` keys an event on kind + order +
// discriminator, so a discriminator that names the cause rather than the refund would let a second,
// different unidentified movement on the same order find the first row and append nothing - the
// second refund would leave no trace at all, which is the failure this row exists to end, one layer
// down.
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

import { lowerSettledMarkerForFailedRefund } from "../../apps/order-service/src/utils/order-refund-record";

const makeTx = (row: Record<string, unknown>) => ({
  orders: {
    findUnique: jest.fn().mockResolvedValue(row),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
});

// One id-less movement of the failure's amount, counted against a payment the failure is not from:
// the collision the refusal is for.
const row = (over: Record<string, unknown> = {}) => ({
  refundSettledMinor: 30_000,
  refundSettledIds: [],
  refundSettledMovements: [
    { refundId: null, amountMinor: 30_000, landedMinor: 30_000, paymentIntentId: "pi_1", driftKey: null },
  ],
  refundFailedIds: [] as string[],
  refundAttributedDriftKeys: [] as string[],
  ...over,
});

const unidentified = (tx: any, refundId: string) =>
  lowerSettledMarkerForFailedRefund({
    tx,
    orderId: "order-1",
    refundId,
    amountMinor: 30_000,
    paymentIntentId: "pi_2",
  });

beforeEach(() => {
  recorded.length = 0;
});

it("records the movement it could not identify, so an admin can act on it", async () => {
  const tx = makeTx(row());

  const result = await unidentified(tx as any, "re_failed");

  // The refusal is unchanged: nothing was released and the money stays counted.
  expect(result).toMatchObject({ ok: false, reason: "unidentified_movement" });
  expect(recorded).toHaveLength(1);
  // The same handle the tombstone was written through, not the root client.
  expect(recorded[0].db).toBe(tx);
  expect(recorded[0].event).toMatchObject({
    orderId: "order-1",
    kind: "refund_record_refused",
    actorType: "provider",
    data: {
      amountMinor: 30_000,
      refundOutcome: "refunded",
      reason: "unidentified_movement",
      refusedStatus: null,
      refundId: "re_failed",
      paymentIntentId: "pi_2",
      candidates: [{ amountMinor: 30_000, landedMinor: 30_000, paymentIntentId: "pi_1" }],
    },
  });
  // No resulting figure: the column did not move, and an event that named one would be claiming a
  // write this refusal did not make.
  expect(recorded[0].event.data).not.toHaveProperty("settledMinor");
});

it("gives a second, different unidentified movement on the same order its own row", async () => {
  const tx = makeTx(row());

  await unidentified(tx as any, "re_first");
  await unidentified(tx as any, "re_second");

  expect(recorded).toHaveLength(2);
  // The key the store computes, compared as the store computes it: two refunds, two rows.
  const keys = recorded.map((entry) => `${entry.event.kind}:${entry.event.orderId}:${entry.event.discriminator}`);
  expect(new Set(keys).size).toBe(2);
  expect(recorded[0].event.discriminator).toContain("re_first");
  expect(recorded[1].event.discriminator).toContain("re_second");
});
