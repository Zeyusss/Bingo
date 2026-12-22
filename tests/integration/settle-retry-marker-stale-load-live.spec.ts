// What the retry settle adds to the marker when the row settled while the sweep was deciding.
//
// The retry arm records a refund it has just asked the provider to send, and the figure it moves
// is what that pass sent (`owedMinor`), not the order's remainder (settle-pending-refund.ts:1236).
// That figure used to be handed to the marker writer as a caller-built object, whose arm (an
// absolute set on a row with no marker, an increment on a row with one) was decided from the row
// the sweep loaded. The writer's where is pinned to the figure its OWN transaction read, so a row
// whose marker was absent at the load and has since settled matched that pin and took the absolute
// arm: the newer figure was replaced by this pass's delta, and money that had settled was
// un-counted on the column a hand payout is priced from (caseHandRefundPrice).
//
// The window is driven by construction, not by timing: the order is read, a second writer raises
// the marker, and the sweep is handed the read from before it. In production the second writer is
// a charge.refunded allocation or a case clear, both of which raise the marker without moving the
// status or the committed figure this write's where is pinned to.
import prisma from "@packages/libs/prisma";
const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

describe("the retry settle that records what it sent on a marker that moved", () => {
  let settlePendingRefund: any;

  beforeAll(() => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/settle-retry-marker-stale-load-live.spec.ts",
    );
    settlePendingRefund = require("../../apps/order-service/src/utils/settle-pending-refund").settlePendingRefund;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("adds the delta to the marker the row holds now, not an absolute set from the load", async () => {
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
        paymentIntentId: "pi_stub_retry_stale_load",
        sessionId: "cs_stub_retry_stale_load",
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        // A cancel that could not read the provider's answer: it records the fifty pounds the row
        // owes and no marker, because nothing had settled when it looked. The column is absent, not
        // zero - that is what makes the caller's own read answer "markerless".
        refundedMinor: 0,
        refundOwedMinor: 5000,
      },
    });

    // The read the sweep acts on: no marker on this row yet.
    const loaded = await (prisma as any).orders.findUnique({ where: { id: order.id } });
    expect(loaded.refundSettledMinor ?? null).toBeNull();

    // The second writer: two hundred settles in the window, moving no status and no committed
    // figure, so every other term of the sweep's write still matches.
    await (prisma as any).orders.updateMany({
      where: { id: order.id },
      data: { refundSettledMinor: 20000 },
    });

    const logger = { info: () => {}, warning: () => {}, error: () => {} };
    await settlePendingRefund(loaded, {
      prisma,
      // The provider holds nothing for this order, so this pass sends the fifty pounds the row
      // owes and is told the refund went through: the arm that records money this pass moved.
      refundAlreadyIssued: async () => "not-issued",
      refundStateAtProvider: async () => ({ state: "none" }),
      processRefund: async () => ({ refunded: true, refundId: "re_retry_stale_load" }),
      logger,
    });

    const after = await (prisma as any).orders.findUnique({ where: { id: order.id } });
    // The marker held 200.00 when this write read it, and this pass moved 50.00: 250.00. The
    // absolute set the stale load used to produce wrote 50.00 over the 200.00 that had settled.
    expect(after.refundSettledMinor).toBe(25000);
    expect(after.refundStatus).toBe("refunded");

    const events = await (prisma as any).order_events.findMany({
      where: { orderId: order.id, kind: "refund_settled" },
    });
    expect(events).toHaveLength(1);
    // The log states what this pass sent, and that figure does not move with the marker's: the
    // pass asked the provider for 50.00 whatever the row had already settled.
    expect(events[0].data.amountMinor).toBe(5000);
    // Fifty of three hundred went back here, so the order is not fully refunded.
    expect(events[0].data.full).toBe(false);

    await (prisma as any).orders.deleteMany({ where: { id: order.id } });
    await (prisma as any).order_events.deleteMany({ where: { orderId: order.id } });
  });
});
