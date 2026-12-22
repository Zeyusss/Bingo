// What the settle records when the marker moved between the load and the write.
//
// The retry arm that records a refund the provider already paid out prices the marker from
// `total - refundSettledMinor`, off the row the sweep was handed (settle-pending-refund.ts:669-672).
// The write that records it pins `refundSettledMinor` to the figure its OWN transaction read
// (settle-pending-refund.ts:196, read at :119) - a newer read by construction, since it happens
// after the load. So a marker that rises in that window satisfies the pin, and a remainder
// computed against the old marker lands on top of the new one: the row records more settled than
// the order is worth, which is the column a later hand payout is priced from.
//
// The window is driven by construction, not by timing: the order is read, a second writer raises
// the marker, and the sweep is handed the read from before it. No sleeps, no retries - the only
// thing the case reproduces is the order of two reads the code already takes.
//
// In production the second writer is a charge.refunded allocation or a case clear, both of which
// raise the marker without moving the status or the committed figure the rest of this write's
// where is pinned to.
import prisma from "@packages/libs/prisma";
const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

describe("the settle that records a provider-paid refund against a stale remainder", () => {
  let settlePendingRefund: any;

  beforeAll(() => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/settle-marker-stale-remainder-live.spec.ts",
    );
    settlePendingRefund = require("../../apps/order-service/src/utils/settle-pending-refund").settlePendingRefund;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("lands the marker on the order's total, not past it", async () => {
    const order = await (prisma as any).orders.create({
      data: {
        stateVersion: 0,
        shopId: "6b1afe1dae55aa51c5f74c63",
        userId: "6b1afe1dae55aa51c5f74c64",
        products: [],
        total: 300,
        status: "Cancelled",
        refundStatus: "pending",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_stub_stale_remainder",
        sessionId: "cs_stub_stale_remainder",
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        refundedMinor: 0,
        refundOwedMinor: 5000,
        // A hundred of the three hundred has settled when the sweep reads the row.
        refundSettledMinor: 10000,
        refundSettledBaseMinor: 10000,
      },
    });

    // The read the sweep acts on. Everything below is measured against this row, not the database.
    const loaded = await (prisma as any).orders.findUnique({ where: { id: order.id } });
    expect(loaded.refundSettledMinor).toBe(10000);

    // The second writer: another hundred settles in the window, moving no status and no
    // committed figure. Every other term of the sweep's write still matches.
    await (prisma as any).orders.updateMany({
      where: { id: order.id },
      data: { refundSettledMinor: 20000 },
    });

    const logger = { info: () => {}, warning: () => {}, error: () => {} };
    await settlePendingRefund(loaded, {
      prisma,
      // The provider already holds the refund and says it paid out: the arm that records
      // money which moved before this write, and therefore prices it from the row.
      refundAlreadyIssued: async () => "issued",
      refundStateAtProvider: async () => ({ state: "succeeded", refundIds: ["re_stale_remainder"] }),
      processRefund: async () => {
        throw new Error("this arm sends nothing");
      },
      logger,
    });

    const after = await (prisma as any).orders.findUnique({ where: { id: order.id } });
    // The order is worth 300.00, so no marker on it may stand above 30000: the figure is read as
    // money that settled, and the hand payout prices the decision from it.
    expect(after.refundSettledMinor).toBeLessThanOrEqual(30000);
    // The marker rose from the 20000 it actually held to the total, and by nothing else.
    expect(after.refundSettledMinor).toBe(30000);
    expect(after.refundStatus).toBe("refunded");

    const events = await (prisma as any).order_events.findMany({
      where: { orderId: order.id, kind: "refund_settled" },
    });
    expect(events).toHaveLength(1);
    // What the write moved: the total less the marker it found in its own transaction, not the
    // total less the marker the sweep loaded.
    expect(events[0].data.amountMinor).toBe(10000);
    expect(events[0].data.full).toBe(true);

    await (prisma as any).orders.deleteMany({ where: { id: order.id } });
    await (prisma as any).order_events.deleteMany({ where: { orderId: order.id } });
  });
});
