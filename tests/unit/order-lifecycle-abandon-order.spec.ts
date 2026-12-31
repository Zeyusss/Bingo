// One order leaving pending_payment must not take the rest of the sweep with
// it. The sweep itself registers crons at import, so the per-order step is
// exported with its dependencies and exercised here directly.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => {
  // The version the order's row moves to: the row carries 1, so the write lands on 2, and a second
  // write in the same case lands on the next number. The mock answers from this store rather than a
  // canned 1, which is the number the writer compares a reply against.
  const orderVersions = new Map<string, number>();
  const versionMove = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
    orderVersions.set(String(orderId), next);
    return { value: { stateVersion: next }, ok: 1 };
  };
  return {
  __esModule: true,
  default: {
    $runCommandRaw: jest.fn(async (command: any) => versionMove(command)),
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
      // The writer reads the row before the claim, to fold its state snapshot.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 1, stateProjection: null }),
    },
    reconciliation_work_items: { findUnique: jest.fn(), create: jest.fn() },
    $transaction: jest.fn(),
  },
  };
});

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

// The single event a version-1 row has behind it: the order was placed. The writer's
// fallback folds this when a row's snapshot is unreadable, so a double that answers an
// empty log would be modelling a row that cannot exist.
const PLACED_EVENT = { seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null };
import { unset } from "@packages/libs/mongo/unset";
import { refundDecidedAtAll } from "../../apps/order-service/src/utils/refund-obligations";
import { noCaseHoldsTheMoney } from "../../apps/order-service/src/utils/case-rules";
import { releaseReservation } from "../../apps/order-service/src/utils/stock-reservation";
import {
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
} from "@packages/utils/reconciliation-reason";
import prisma from "@packages/libs/prisma";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";

const order = {
  sessionId: "session-1",
  paymentIntentId: "pi_1",
  items: [{ productId: "product-1", quantity: 2 }],
};

// The state write runs inside a transaction, so the double has to hand one back:
// `withOrderEvent` opens it and the callback receives the client it writes with.
const makePrisma = () => {
  // The row carries 1, so the version write lands on 2 - the number the writer compares a reply
  // against. Its own store, because this client is built per case and the module's is the factory's.
  const rowVersions = new Map<string, number>();
  const moveVersion = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (rowVersions.get(String(orderId)) ?? 1) + 1;
    rowVersions.set(String(orderId), next);
    return { value: { stateVersion: next }, ok: 1 };
  };
  const db: any = {
    orders: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
      // The read-back that turns the claim into the event's seq.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 1 }),
    },
    $runCommandRaw: jest.fn(async (command: any) => moveVersion(command)),
    order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      // One event, because the row is at version 1 - its creation. A log of nothing is a
      // state no real version-1 row can be in.
      findMany: jest.fn(async () => [PLACED_EVENT]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
  };
  db.$transaction = jest.fn(async (fn: any) => fn(transactionView(db)));
  return db;
};

const makeDeps = (overrides: any = {}) => ({
  prisma: makePrisma(),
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
      data: { status: "abandoned",
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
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

  const queue = (prisma as any).reconciliation_work_items;

  beforeEach(() => {
    jest.clearAllMocks();
    orders.findMany.mockResolvedValue([]);
    orders.updateMany.mockResolvedValue({ count: 1 });
    orders.count.mockResolvedValue(0);
    queue.findUnique.mockResolvedValue(null);
    queue.create.mockResolvedValue({ id: "q_1" });
    (prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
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

  // Row 1193. A live intent used to be skipped forever: the order stayed pending_payment,
  // the only trace was a warning line, and nothing owned it. It is still not abandoned - it
  // may already be paid - but the decision now has a row, a reason code and a due time.
  it("hands an order whose intent is still live to the reconciliation queue, and does not close it", async () => {
    orders.findMany.mockResolvedValueOnce([
      { id: "order-1", paymentIntentId: "pi_1", sessionId: "session-1", items: [] },
    ]);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "processing" });

    await sweepAbandonedOrders();

    expect(queue.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        queue: "order_expiry",
        subjectId: "order-1",
        reasonCode: "payment_unconfirmed_at_expiry",
      }),
    });
    expect(orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "order-1", status: "pending_payment" }),
        data: expect.objectContaining({
          reconciliationKind: "payment_unconfirmed_at_expiry",
          reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
        }),
      }),
    );
    expect(orders.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "abandoned" } }),
    );
  });

  it("hands an order the provider could not be asked to the queue with the other code", async () => {
    orders.findMany.mockResolvedValueOnce([
      { id: "order-1", paymentIntentId: "pi_1", sessionId: "session-1", items: [] },
    ]);
    (stripe as any).paymentIntents.retrieve.mockRejectedValue(new Error("stripe down"));

    await sweepAbandonedOrders();

    expect(queue.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ subjectId: "order-1", reasonCode: "provider_unreachable_at_expiry" }),
    });
    expect(orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reconciliationKind: "provider_unreachable_at_expiry",
          reconciliationReason: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
        }),
      }),
    );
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
      data: {
        status: "abandoned",
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
    });
    expect(releaseReservation).toHaveBeenCalledWith({
      sessionId: "session-1",
      items,
      reason: "order order-1 abandoned",
    });
  });

  // Row 4331. The order a 201 creates keeps its status and its stock reservation
  // after the checkout session itself has expired: the redis key is gone, the
  // page is dead, and the row is still pending_payment with a unit held until
  // this sweep runs. The row's close condition asks for a case that drives an
  // orphaned session to expiry and says what happens to the order and the
  // reservation, so this one starts from the expiry the sweep selects on - an
  // order with no payment intent, which is the shape an orphaned 201 leaves.
  it("selects an order on the session's own expiry, and releases it without asking the provider", async () => {
    const items = [{ productId: "product-1", quantity: 1 }];
    orders.findMany.mockResolvedValueOnce([
      {
        id: "order-1018",
        paymentIntentId: null,
        sessionId: "session-orphaned",
        // One minute past the session's expiry, not the half-hour staleness the
        // challenge case uses: the sweep selects on `checkoutExpiresAt`, which is
        // the moment the session's own key went, and the fifteen-minute cron is
        // the only delay after it.
        checkoutExpiresAt: new Date(Date.now() - 60 * 1000),
        items,
      },
    ]);

    // The clock the sweep reads is bracketed, so the bound can be checked against
    // the moment the query was built rather than against "some Date": a bound half
    // an hour back is a different sweep, and `toEqual({ lt: expect.any(Date) })`
    // would not have told the two apart.
    const beforeTheSweep = Date.now();
    await sweepAbandonedOrders();
    const afterTheSweep = Date.now();

    // The expiry is what puts it in the set: an arm asks for a `checkoutExpiresAt`
    // already in the past, which is the session's own deadline rather than a fixed
    // staleness measured on the order. The bound is `now` at the moment the sweep
    // built its query, so it sits inside the bracket taken either side of the call
    // - no tolerance to tune, and a bound of `now - 30 minutes` falls outside it.
    const [[candidate]] = candidateCalls();
    const expiredArm = (candidate.where.OR ?? []).find((arm: any) => arm?.checkoutExpiresAt);
    expect(expiredArm).toBeDefined();
    const bound = expiredArm.checkoutExpiresAt.lt;
    expect(bound).toBeInstanceOf(Date);
    expect(bound.getTime()).toBeGreaterThanOrEqual(beforeTheSweep);
    expect(bound.getTime()).toBeLessThanOrEqual(afterTheSweep);

    // An orphan with no intent is not asked about at the provider: there is
    // nothing to retrieve, so the row goes straight to the release.
    expect((stripe as any).paymentIntents.retrieve).not.toHaveBeenCalled();

    // The two facts the row is about: the unit goes back, and the order leaves
    // pending_payment - guarded on the status it was in, so a row another path
    // already moved is not closed twice.
    expect(releaseReservation).toHaveBeenCalledWith({
      sessionId: "session-orphaned",
      items,
      reason: "order order-1018 abandoned",
    });
    expect(orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1018", status: "pending_payment", AND: [unset("needsReconciliationAt")] },
      data: {
        status: "abandoned",
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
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
      where: {
        id: "order-2",
        status: "abandoned",
        AND: [unset("needsReconciliationAt"), refundDecidedAtAll],
      },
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
        AND: [unset("paymentIntentId"), refundDecidedAtAll],
      },
      data: { isDeleted: true, deletedAt: expect.any(Date) },
    });
  });
});

// The claim that closes a charged order is a refund decision: it writes
// "pending" and hands the order to the refund job. A row whose refund is
// already decided must not be rewritten to it - a bank dispute would be
// overwritten with "pending" and the full total paid on a charge the bank had
// already reversed.
//
// What the fake below is: one row, and the `where` the code passes applied to
// it. A mock that answers count: 1 whatever the filter says would make this
// test pass with no guard at all. What it is not: a transaction, a concurrent
// writer, or Mongo's own matching - the clause's shape is pinned separately in
// optional-column-filters.spec.ts.
const matchesWhere = (row: Record<string, any>, where: any): boolean => {
  if (!where) return true;
  return Object.entries(where).every(([key, value]: [string, any]) => {
    if (key === "AND") return (value as any[]).every((clause) => matchesWhere(row, clause));
    if (key === "OR") return (value as any[]).some((clause) => matchesWhere(row, clause));
    const field = row[key];
    if (value && typeof value === "object") {
      if ("notIn" in value) {
        // Absent is not "not in the list" on this client, which is why the
        // filter carries its own absent arm.
        return field !== undefined && field !== null && !value.notIn.includes(field);
      }
      if (value.isSet === false) return field === undefined;
      if (value.isSet === true) return field !== undefined;
      if (Array.isArray(value.in)) return field !== undefined && value.in.includes(field);
      if (value.lt !== undefined) return field !== undefined && new Date(field).getTime() < new Date(value.lt).getTime();
    }
    return field === value;
  });
};

describe("the claim that closes a charged order whose refund is already decided", () => {
  const orders = (prisma as any).orders;
  // The row as the store holds it: the sweep reads it as abandoned, and the
  // claim's filter names that status, so a fixture without it would make every
  // clause look like a miss.
  const chargedRow = (extra: Record<string, any> = {}) => ({
    id: "order-3",
    status: "abandoned",
    paymentIntentId: "pi_3",
    sessionId: "session-3",
    paidIntentSeenAt: new Date(Date.now() - 61 * 60 * 1000),
    ...extra,
  });
  // Writes the fake store actually applied, not the ones it was asked to make:
  // a refused claim still reaches updateMany, and only the store can say whether
  // the filter matched.
  const applied: any[] = [];
  const appliedCancels = () => applied.filter((args) => args?.data?.status === "Cancelled");
  const storeApplyingWhere = (row: Record<string, any>) =>
    jest.fn(async (args: any) => {
      const matched = args.data?.status !== "Cancelled" || matchesWhere(row, args.where);
      if (matched) applied.push(args);
      return { count: matched ? 1 : 0 };
    });

  beforeEach(() => {
    jest.clearAllMocks();
    applied.length = 0;
    orders.findMany.mockResolvedValue([]);
    orders.count.mockResolvedValue(0);
    (stripe as any).paymentIntents.retrieve.mockResolvedValue({ status: "succeeded" });
  });

  it.each(["disputed", "manual", "manual_pending", "refunded"])(
    "does not cancel a charged order whose refund is already %s",
    async (refundStatus) => {
      const row = chargedRow({ refundStatus });
      orders.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      orders.updateMany.mockImplementation(storeApplyingWhere(row));

      await sweepAbandonedOrders();

      expect(appliedCancels()).toHaveLength(0);
    },
  );

  it("still cancels a charged order whose refund state was never written", async () => {
    // The control: without it, a guard that skipped every row would pass the
    // tests above. An order with no refundStatus is an order with no refund.
    const row = chargedRow();
    orders.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    orders.updateMany.mockImplementation(storeApplyingWhere(row));

    await sweepAbandonedOrders();

    expect(appliedCancels()).toHaveLength(1);
    expect(appliedCancels()[0].data).toEqual(
      expect.objectContaining({ status: "Cancelled", refundStatus: "pending" }),
    );
  });
});

// Row 815: the soft delete is the last place a stuck order's money record can
// vanish. An order nobody ever closed - still pending_payment, or abandoned -
// with a refund queued on it, paid back, paid by hand or under a bank dispute,
// reaches the thirty day cleanup with that question recorded on the row and
// nowhere else. The delete takes the row out of every isDeleted-filtered read,
// the refund and reconcile paths included, so the payout is made and no record
// of it survives.
describe("row 815: the cleanup keeps an order that carries a refund record", () => {
  const orders = (prisma as any).orders;
  const abandonedRow = (extra: Record<string, any> = {}) => ({
    id: "order-9",
    status: "abandoned",
    createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
    isDeleted: false,
    ...extra,
  });
  // The rows the store would delete, from the where the code passes. A mock that
  // answers the count whatever the filter says would pass with no clause at all.
  const deletedIds = async (rows: any[]) => {
    orders.updateMany.mockClear();
    orders.updateMany.mockResolvedValue({ count: 0 });
    await cleanupAbandonedOrders();
    const where = orders.updateMany.mock.calls[0][0].where;
    return rows.filter((row) => matchesWhere(row, where)).map((row) => row.id);
  };

  beforeEach(() => {
    orders.findMany.mockResolvedValue([]);
    orders.count.mockResolvedValue(0);
  });

  it("still deletes an abandoned order with no refund on it", async () => {
    // The control: a clause that kept every row would pass the case below.
    expect(await deletedIds([abandonedRow({ id: "plain" })])).toEqual(["plain"]);
  });

  it("keeps the row when the refund is queued, already back, or paid by hand", async () => {
    // "pending" is the arm that separates this from the drain's filter, and the
    // reason the cleanup does not reuse it: refundNotDecided lets a pending
    // refund through on purpose, because in the drain that refund still has a
    // move to make. Here the row is the only record that it is owed.
    expect(
      await deletedIds([
        abandonedRow({ id: "queued", refundStatus: "pending" }),
        abandonedRow({ id: "back", refundStatus: "refunded" }),
        abandonedRow({ id: "hand", refundStatus: "manual" }),
        abandonedRow({ id: "bank", refundStatus: "disputed" }),
      ]),
    ).toEqual([]);
  });
});

// Row 863: a "refunded" order that no drain will ever reach.
//
// Row 815 stopped the cleanup deleting a row that carries a refund record. A
// preserved row still needs something that ends it, and for "refunded" nothing
// does: the drain's status-only close runs only from a case decision or a
// webhook redelivery, on a session that has a held refund obligation, and these
// orders have neither. The sweep is the one place that sees them, so it is where
// the close goes - and it closes them with the same three pieces the abandon
// carries (stock back, coupon use back, intent cancelled), because a close that
// skips one of those is not the same close.
describe("row 863: the sweep ends an order whose refund already went back", () => {
  const orders = (prisma as any).orders;
  const refunded = { ...order, refundStatus: "refunded" };

  it("closes it instead of abandoning it, with all three pieces the abandon carries", async () => {
    const deps = makeDeps();
    const releaseClaim = jest.fn().mockResolvedValue(1);
    (deps as any).releaseCouponClaim = releaseClaim;

    const claimed = await abandonOrder("order-1", refunded, deps as any);

    expect(claimed).toBe(true);
    // The three pieces, in the order the abandon does them.
    expect(deps.releaseReservation).toHaveBeenCalledWith({
      sessionId: "session-1",
      items: order.items,
      reason: "order order-1 abandoned",
    });
    expect(releaseClaim).toHaveBeenCalledWith({ prisma: deps.prisma, sessionId: "session-1" });
    expect(deps.stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_1");
    // And the state that ends it. The refund state is on the write as well as on
    // the page: a close is final in a way an abandon is not, so it may not rest
    // on a read the row has since contradicted.
    expect(deps.prisma.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-1",
        status: "pending_payment",
        AND: [unset("needsReconciliationAt"), { refundStatus: "refunded" }],
      },
      data: { status: "Cancelled",
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
    });
  });

  it("still abandons an order whose refund is queued rather than back", async () => {
    // The control: only money that has already gone back closes the order. A
    // queued refund is the refund job's, and the order it belongs to is
    // abandoned so the intent sweep and the queue can find it.
    const deps = makeDeps();

    await abandonOrder("order-1", { ...order, refundStatus: "pending" }, deps as any);

    expect(deps.prisma.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", status: "pending_payment", AND: [unset("needsReconciliationAt")] },
      data: { status: "abandoned",
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
    });
  });

  it("closes an abandoned order whose refund is back and whose intent is gone", async () => {
    orders.findMany.mockResolvedValue([]);
    // Three pages: the pending candidates, the stale intents, then this one.
    orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "order-7" }]);

    await sweepAbandonedOrders();

    expect(orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "order-7",
        status: "abandoned",
        refundStatus: "refunded",
        AND: [unset("needsReconciliationAt"), unset("paymentIntentId"), ...noCaseHoldsTheMoney().AND],
      },
      data: {
        status: "Cancelled",
        updatedAt: expect.any(Date),
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
    });
  });

  it("does not look at an abandoned refunded order that still carries its intent", async () => {
    // A live intent can still be charged, and the webhook may only claim a
    // pending_payment or abandoned order: closing one early would lose the
    // charge instead of the refund. The pointer is the evidence the intent is
    // dead, and the stale-intent sweep above is what clears it.
    orders.findMany.mockResolvedValue([]);

    await sweepAbandonedOrders();

    const refundedPage = (orders.findMany as jest.Mock).mock.calls.find(
      ([args]: any[]) => args.where?.refundStatus === "refunded",
    );
    expect(refundedPage).toBeDefined();
    expect(refundedPage[0].where).toEqual(
      expect.objectContaining({ status: "abandoned", refundStatus: "refunded" }),
    );
    expect(refundedPage[0].where.AND).toEqual(
      expect.arrayContaining([unset("paymentIntentId"), ...noCaseHoldsTheMoney().AND]),
    );
  });
});
