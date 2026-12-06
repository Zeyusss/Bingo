// One order leaving pending_payment must not take the rest of the sweep with
// it. The sweep itself registers crons at import, so the per-order step is
// exported with its dependencies and exercised here directly.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() } },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));

jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import { abandonOrder, sweepAbandonedOrders, cleanupAbandonedOrders } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { unset } from "@packages/libs/mongo/unset";
import { releaseReservation } from "../../apps/order-service/src/utils/stock-reservation";
import prisma from "@packages/libs/prisma";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";

const order = {
  sessionId: "session-1",
  paymentIntentId: "pi_1",
  items: [{ productId: "product-1", quantity: 2 }],
};

const makeDeps = (overrides: any = {}) => ({
  prisma: {
    orders: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
  },
  stripe: { paymentIntents: { cancel: jest.fn().mockResolvedValue({}), retrieve: jest.fn() } },
  releaseReservation: jest.fn().mockResolvedValue(undefined),
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
  ...overrides,
});

describe("abandonOrder", () => {
  it("releases the stock and cancels the intent for one order", async () => {
    const deps = makeDeps();

    const claimed = await abandonOrder("order-1", order, deps as any);

    expect(claimed).toBe(true);
    expect(deps.prisma.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment", AND: [unset("needsReconciliationAt")] },
      data: { status: "abandoned" },
    });
    expect(deps.releaseReservation).toHaveBeenCalledWith({
      sessionId: "session-1",
      items: order.items,
      reason: "order order-1 abandoned",
    });
    expect(deps.stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_1");
  });

  it("gives back the coupon use the abandoned session held", async () => {
    // The checkout held a use of its coupon. Left behind, the claim would keep
    // the buyer's allowance spent for its whole window and refuse them a code
    // they never got to use.
    const releaseClaim = jest.fn().mockResolvedValue(1);
    const deps = makeDeps({ releaseCouponClaim: releaseClaim });

    await abandonOrder("order-1", order, deps as any);

    expect(releaseClaim).toHaveBeenCalledWith({
      prisma: deps.prisma,
      sessionId: "session-1",
    });
  });

  it("still abandons the order when the coupon claim cannot be released", async () => {
    const deps = makeDeps({
      releaseCouponClaim: jest.fn().mockRejectedValue(new Error("claims unavailable")),
    });

    const claimed = await abandonOrder("order-1", order, deps as any);

    expect(claimed).toBe(true);
    expect(deps.stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_1");
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("coupon use its session session-1 held could not be released"),
    );
  });

  it("keeps the intent while a sibling order of the same session is still pending", async () => {
    // One session's orders share a single payment intent: a multi-shop cart.
    // Cancelling it here would take the payment path away from an order the
    // buyer can still complete.
    const deps = makeDeps();
    deps.prisma.orders.count.mockResolvedValue(1);

    const claimed = await abandonOrder("order-1", order, deps as any);

    expect(claimed).toBe(true);
    expect(deps.prisma.orders.count).toHaveBeenCalledWith({
      where: { sessionId: "session-1", status: "pending_payment" },
    });
    expect(deps.stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(deps.logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Kept payment intent pi_1"),
    );
  });

  it("keeps the intent when it cannot tell whether a sibling is pending", async () => {
    const deps = makeDeps();
    deps.prisma.orders.count.mockRejectedValue(new Error("db down"));

    const claimed = await abandonOrder("order-1", order, deps as any);

    // The order still leaves pending_payment; the intent survives for the
    // sweep to settle once the sibling question can be answered.
    expect(claimed).toBe(true);
    expect(deps.stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Could not check the other orders of session session-1"),
    );
  });

  it("keeps the order pending when the release throws, so the sweep tries again", async () => {
    // The contract this replaces was "abandon it anyway and log the ids": the
    // order left pending_payment before its units were back, and nothing ever
    // looked at it again.
    const deps = makeDeps({
      releaseReservation: jest.fn().mockRejectedValue(new Error("reservation table unavailable")),
    });

    const claimed = await abandonOrder("order-1", order, deps as any);

    expect(claimed).toBe(false);
    expect(deps.prisma.orders.updateMany).not.toHaveBeenCalled();
    expect(deps.stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Could not abandon order order-1 this run"),
    );
  });

  it("keeps the order pending when a row could not be released, and says why", async () => {
    const deps = makeDeps({
      releaseReservation: jest.fn().mockResolvedValue({ released: 0, stuck: 1 }),
    });

    const claimed = await abandonOrder("order-1", order, deps as any);

    expect(claimed).toBe(false);
    // Not abandoned, not cancelled: the next sweep retries it after the reserved
    // stock reconcile has raised the counter to the held rows.
    expect(deps.prisma.orders.updateMany).not.toHaveBeenCalled();
    expect(deps.stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(deps.logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("keeps its stock reservation: 1 row(s) could not be released"),
    );
    // A row can stay held for reasons other than a counter that does not cover
    // it, so the sweep must not name that one cause: the release logs the reason
    // for each row itself.
    const warned = (deps.logger.warning as jest.Mock).mock.calls
      .map((call) => String(call[0]))
      .join("\n");
    expect(warned).not.toMatch(/reservedStock does not cover/);
  });

  it("reports false instead of throwing when the claim itself fails", async () => {
    const deps = makeDeps({
      prisma: { orders: { updateMany: jest.fn().mockRejectedValue(new Error("write conflict")) } },
    });

    await expect(abandonOrder("order-1", order, deps as any)).resolves.toBe(false);
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Could not abandon order order-1 this run"),
    );
    // The release runs first now, so it is attempted before the claim that
    // fails; a release is once per row, so this cannot hand anything back twice.
    expect(deps.releaseReservation).toHaveBeenCalledTimes(1);
  });

  it("does nothing when another run already moved the order", async () => {
    const deps = makeDeps({
      prisma: { orders: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) } },
    });

    await expect(abandonOrder("order-1", order, deps as any)).resolves.toBe(false);
    // The release is attempted first and finds nothing to claim, because the run
    // that moved the order already released its rows; the order is not touched
    // again and its intent is left alone.
    expect(deps.releaseReservation).toHaveBeenCalledTimes(1);
    expect(deps.stripe.paymentIntents.cancel).not.toHaveBeenCalled();
  });

  // Row 181: Stripe refuses to cancel an intent that has already succeeded, and
  // that refusal is money landing on the order this run just abandoned. It used
  // to be logged and left to a webhook that may never arrive. This pins the
  // stamp, not a refund: the sweep queues the refund once the grace is up.
  it("stamps the order so the sweep queues its refund after the grace", async () => {
    const deps = makeDeps();
    deps.stripe.paymentIntents.cancel.mockRejectedValue(
      new Error("You cannot cancel this PaymentIntent because it has a status of succeeded."),
    );
    deps.stripe.paymentIntents.retrieve.mockResolvedValue({ status: "succeeded" });

    const claimed = await abandonOrder("order-1", order, deps as any);

    expect(claimed).toBe(true);
    expect(deps.stripe.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1");
    // First sighting of the charge: stamped, so the grace period runs from now.
    expect(deps.prisma.orders.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "order-1",
        status: "abandoned",
        AND: [unset("paidIntentSeenAt"), unset("needsReconciliationAt")],
      },
      data: { paidIntentSeenAt: expect.any(Date) },
    });
  });

  it("queues nothing when the intent cannot be read after the cancel failed", async () => {
    const deps = makeDeps();
    deps.stripe.paymentIntents.cancel.mockRejectedValue(new Error("network"));
    deps.stripe.paymentIntents.retrieve.mockRejectedValue(new Error("stripe down"));

    const claimed = await abandonOrder("order-1", order, deps as any);

    expect(claimed).toBe(true);
    // No guess with money: the sweep looks again next run.
    expect(deps.prisma.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(deps.logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("after its cancel failed"),
    );
  });
});

// The sweep is a page of fifty, so an order it cannot process yet must not sit
// at the head of that page forever. Never-tried orders are asked for on their
// own, then the tried ones by how long ago they were tried: the order is stated
// in the queries rather than left to how the database sorts a missing value.
describe("sweepAbandonedOrders", () => {
  const orders = (prisma as any).orders;
  const candidateCalls = () =>
    (orders.findMany as jest.Mock).mock.calls.filter(([args]) => args.where?.status === "pending_payment");

  beforeEach(() => {
    jest.clearAllMocks();
    orders.findMany.mockResolvedValue([]);
    orders.updateMany.mockResolvedValue({ count: 1 });
    orders.count.mockResolvedValue(0);
  });

  it("asks for the never-tried orders first, then the tried ones by last attempt", async () => {
    await sweepAbandonedOrders();

    expect(orders.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [unset("sweepAttemptedAt"), unset("needsReconciliationAt")],
        }),
        orderBy: { checkoutExpiresAt: "asc" },
        take: 50,
      }),
    );
    expect(orders.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          sweepAttemptedAt: { isSet: true },
          AND: [unset("needsReconciliationAt")],
        }),
        orderBy: [{ sweepAttemptedAt: "asc" }, { checkoutExpiresAt: "asc" }],
        take: 50,
      }),
    );
  });

  it("does not ask for the tried page when the never-tried one fills it", async () => {
    orders.findMany.mockResolvedValueOnce(
      Array.from({ length: 50 }, (_, i) => ({ id: `order-${i}`, paymentIntentId: null, sessionId: `s-${i}`, items: [] })),
    );

    await sweepAbandonedOrders();

    expect(candidateCalls()).toHaveLength(1);
  });

  it("stamps an order whose intent is still alive, so it drops down the page", async () => {
    orders.findMany.mockResolvedValueOnce([
      { id: "order-1", paymentIntentId: "pi_1", sessionId: "session-1", items: [] },
    ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "processing" });

    await sweepAbandonedOrders();

    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
    expect(orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "abandoned" } }),
    );
  });

  it("stamps an order it could not check at Stripe", async () => {
    orders.findMany.mockResolvedValueOnce([
      { id: "order-1", paymentIntentId: "pi_1", sessionId: "session-1", items: [] },
    ]);
    (stripe as any).paymentIntents.retrieve.mockRejectedValue(new Error("stripe down"));

    await sweepAbandonedOrders();

    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
    expect(orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "abandoned" } }),
    );
  });
  // A 3-D Secure challenge holds stock. Skipping requires_action forever
  // protects the buyer mid-challenge and leaves the walk-away case with no
  // owner, so the skip is bounded by the same deadline the intent sweep uses.
  it("leaves an order alone while its challenge is inside the grace period", async () => {
    orders.findMany.mockResolvedValueOnce([
      {
        id: "order-1",
        paymentIntentId: "pi_1",
        sessionId: "session-1",
        checkoutExpiresAt: new Date(Date.now() - 5 * 60 * 1000),
        items: [],
      },
    ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "requires_action" });

    await sweepAbandonedOrders();

    expect(orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "abandoned" } }),
    );
    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
  });

  it("abandons a challenge nobody came back to, and gives the stock back", async () => {
    const items = [{ productId: "product-1", quantity: 2 }];
    orders.findMany.mockResolvedValueOnce([
      {
        id: "order-1",
        paymentIntentId: "pi_1",
        sessionId: "session-1",
        checkoutExpiresAt: new Date(Date.now() - 30 * 60 * 1000),
        items,
      },
    ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "requires_action" });

    await sweepAbandonedOrders();

    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment", AND: [unset("needsReconciliationAt")] },
      data: { status: "abandoned" },
    });
    expect(releaseReservation).toHaveBeenCalledWith({
      sessionId: "session-1",
      items,
      reason: "order order-1 abandoned",
    });
  });

  it("cancels a challenged intent once its grace period has passed", async () => {
    orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "order-2",
          paymentIntentId: "pi_2",
          sessionId: "session-2",
          checkoutExpiresAt: new Date(Date.now() - 30 * 60 * 1000),
        },
      ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "requires_action" });

    await sweepAbandonedOrders();

    expect((stripe as any).paymentIntents.cancel).toHaveBeenCalledWith("pi_2");
    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-2", status: "abandoned", AND: [unset("needsReconciliationAt")] },
      data: { paymentIntentId: null },
    });
  });
  it("keeps sweeping when one order cannot be stamped", async () => {
    orders.findMany.mockResolvedValueOnce([
      { id: "order-1", paymentIntentId: "pi_1", sessionId: "session-1", checkoutExpiresAt: new Date(), items: [] },
      { id: "order-2", paymentIntentId: "pi_2", sessionId: "session-2", checkoutExpiresAt: new Date(), items: [] },
    ]);
    orders.updateMany
      .mockRejectedValueOnce(new Error("write conflict"))
      .mockResolvedValue({ count: 1 });
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "processing" });

    await expect(sweepAbandonedOrders()).resolves.toBeDefined();

    // The second order was still looked at: the failed stamp did not stop the page.
    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-2" },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
  });

  // A charged order whose webhook never arrives used to sit abandoned forever:
  // the sweep saw "succeeded", stamped the order and moved on, trusting a
  // delivery that may never come.
  it("stamps a charged order on the first sighting and leaves it for the webhook", async () => {
    orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "order-1", paymentIntentId: "pi_1", sessionId: "session-1", paidIntentSeenAt: null },
      ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "succeeded" });

    await sweepAbandonedOrders();

    expect(orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        status: "abandoned",
        AND: [unset("paidIntentSeenAt"), unset("needsReconciliationAt")],
      },
      data: { paidIntentSeenAt: expect.any(Date) },
    });
    expect(orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "Cancelled" }) }),
    );
  });

  it("leaves a charged order alone while its grace period is running", async () => {
    orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "order-1",
          paymentIntentId: "pi_1",
          sessionId: "session-1",
          paidIntentSeenAt: new Date(Date.now() - 5 * 60 * 1000),
        },
      ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "succeeded" });

    await sweepAbandonedOrders();

    expect(orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "Cancelled" }) }),
    );
    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: { sweepAttemptedAt: expect.any(Date) },
    });
  });

  it("cancels a charged order and queues its refund once the webhook is late", async () => {
    orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "order-2",
          paymentIntentId: "pi_2",
          sessionId: "session-2",
          paidIntentSeenAt: new Date(Date.now() - 61 * 60 * 1000),
        },
      ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "succeeded" });

    await sweepAbandonedOrders();

    // The status write is the lock the webhook competes with, and the refund
    // job picks the order up from here.
    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-2", status: "abandoned", AND: [unset("needsReconciliationAt")] },
      data: expect.objectContaining({ status: "Cancelled", refundStatus: "pending" }),
    });
  });
});

// Row 180: the daily cleanup is a soft delete, so an order it removes is gone
// from every isDeleted-filtered read, the refund and reconcile paths included.
// An abandoned order that still carries a payment intent is one whose money was
// never settled, so the cleanup leaves it to the sweep.
describe("cleanupAbandonedOrders", () => {
  it("never soft-deletes an abandoned order that still carries a payment intent", async () => {
    await cleanupAbandonedOrders();

    expect((prisma as any).orders.updateMany).toHaveBeenCalledWith({
      where: {
        status: "abandoned",
        createdAt: { lt: expect.any(Date) },
        isDeleted: false,
        AND: [unset("paymentIntentId")],
      },
      data: { isDeleted: true, deletedAt: expect.any(Date) },
    });
  });
});
