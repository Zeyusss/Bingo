jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

// The event this writer appends is asserted in refund-unsettled-reaches-the-log.spec.ts, which is
// the case that owns it. Here it is a stub, so the columns these cases are about stay the subject.
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  __esModule: true,
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
  recordOrderEventIn: jest.fn(async () => ({ count: 1, seq: 1 })),
  orderEventKey: jest.fn((event: any) => `${event.kind}:${event.orderId}:${event.discriminator ?? ""}`),
}));
import { lowerSettledMarkerForFailedRefund } from "../../apps/order-service/src/utils/order-refund-record";

const DRIFT_KEY = "drift:pi_rowprobe:10000";

const makeTx = (row: Record<string, unknown>) => ({
  orders: {
    findUnique: jest.fn().mockResolvedValue(row),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
});

const rowWith = (over: Record<string, unknown> = {}) => ({
  refundSettledMinor: 10000,
  refundSettledIds: [] as string[],
  refundSettledMovements: [
    {
      refundId: "re_1",
      amountMinor: 10000,
      landedMinor: 10000,
      paymentIntentId: "pi_rowprobe",
      driftKey: DRIFT_KEY,
    },
  ],
  refundFailedIds: [] as string[],
  refundAttributedDriftKeys: [DRIFT_KEY] as string[],
  ...over,
});

it("drops the drift key the released movement carried", async () => {
  const tx2 = makeTx(rowWith());
  const result = await lowerSettledMarkerForFailedRefund({
    tx: tx2 as any,
    orderId: "order-1",
    refundId: "re_1",
    amountMinor: 10000,
    paymentIntentId: "pi_rowprobe",
  });

  expect(result).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
  const write = tx2.orders.updateMany.mock.calls[0][0];
  // The money and the name go together: a key left on the order refuses the next clear of the same
  // episode, and that refusal is permanent because nothing else ever removes it.
  expect(write.data.refundAttributedDriftKeys).toEqual({ set: [] });
});

it("drops a drift key a row written before the list kept on the settled ids", async () => {
  const tx2 = makeTx(rowWith({ refundSettledIds: [DRIFT_KEY], refundAttributedDriftKeys: [] }));
  const result = await lowerSettledMarkerForFailedRefund({
    tx: tx2 as any,
    orderId: "order-1",
    refundId: "re_1",
    amountMinor: 10000,
    paymentIntentId: "pi_rowprobe",
  });

  expect(result).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
  expect(tx2.orders.updateMany.mock.calls[0][0].data.refundSettledIds).toEqual({ set: [] });
});

it("leaves the key alone when the movement carries none", async () => {
  const tx2 = makeTx(
    rowWith({
      refundSettledMovements: [
        { refundId: "re_1", amountMinor: 10000, landedMinor: 10000, paymentIntentId: "pi_rowprobe" },
      ],
      refundAttributedDriftKeys: ["drift:pi_other:5000"],
    }),
  );
  const result = await lowerSettledMarkerForFailedRefund({
    tx: tx2 as any,
    orderId: "order-1",
    refundId: "re_1",
    amountMinor: 10000,
    paymentIntentId: "pi_rowprobe",
  });

  expect(result).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
  expect(tx2.orders.updateMany.mock.calls[0][0].data.refundAttributedDriftKeys).toBeUndefined();
});
