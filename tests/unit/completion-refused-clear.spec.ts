// Row 1184: the clear action, on a row a refused completion stamped.
//
// The case recorded why it could not complete the order without ever asking the provider
// whether the money was taken, so the action a person takes here must ask before it turns
// the row into a sale. Scoped to that one reason: every other stamped row is money the
// platform already holds and completes exactly as before, which is the regression this
// file's last two cases exist for.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn() },
    products: { findMany: jest.fn(), findUnique: jest.fn() },
    stock_reservations: { findMany: jest.fn(), updateMany: jest.fn() },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(),
    $runCommandRaw: jest.fn(),
  },
}));

const completeOrders = jest.fn();
class OutOfStockError extends Error {
  productId?: string;
}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError,
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

const refundStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
}));

const captureStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/payment-capture", () => ({
  captureStateAtProvider: (...a: any[]) => captureStateAtProvider(...a),
}));

import prisma from "@packages/libs/prisma";
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  DEFAULT_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
  isCompletionRefusedReconciliationReason,
} from "@packages/utils/reconciliation-reason";
import { clearReconciliation } from "../../apps/order-service/src/controllers/order/reconciliation";

const db = prisma as any;
const STAMP = new Date("2026-12-06T08:00:00.000Z");

const stampedOrder = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "pending_payment",
  sessionId: "session-1",
  shopId: "shop-1",
  userId: "buyer-1",
  isDeleted: false,
  total: 450,
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  items: [{ productId: "p1", quantity: 3 }],
  needsReconciliationAt: STAMP,
  reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON,
  ...over,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (body: Record<string, any> = { reason: "Checked the bank and the payment landed" }) => {
  const res = makeRes();
  const next = jest.fn();
  await clearReconciliation(
    {
      params: { orderId: "507f1f77bcf86cd799439011" },
      body,
      user: { id: "admin-1", role: "admin" },
      requestId: "req-1",
    } as any,
    res,
    next,
  );
  return { res, next };
};

const messageOf = (res: any) => String(res.json.mock.calls[0]?.[0]?.message ?? "");

beforeEach(() => {
  jest.clearAllMocks();
  refundStateAtProvider.mockResolvedValue("none");
  captureStateAtProvider.mockResolvedValue("captured");
  db.orders.findUnique.mockResolvedValue(stampedOrder());
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.stock_reservations.updateMany.mockResolvedValue({ count: 1 });
  db.products.findUnique.mockResolvedValue({ id: "p1" });
  db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);
  db.$runCommandRaw.mockResolvedValue({ n: 1, ok: 1, cursor: { firstBatch: [] } });
  db.$transaction.mockImplementation(async (fn: any) => fn(db));
  completeOrders.mockImplementation(async (orders: any[]) => orders);
});

describe("clearing a row whose completion was refused", () => {
  it("refuses on a provider it could not read, and completes nothing", async () => {
    captureStateAtProvider.mockResolvedValue("unknown");

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("could not be read");
    expect(messageOf(res)).toContain("stamp is still on it");
    expect(completeOrders).not.toHaveBeenCalled();
    // The question was asked about this order, not about an empty row.
    expect(captureStateAtProvider).toHaveBeenCalledTimes(1);
    expect(captureStateAtProvider.mock.calls[0][0]).toEqual({
      id: "order-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    // Nothing was released or claimed on the way to the refusal.
    expect(db.stock_reservations.updateMany).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses on a payment the provider says was never taken, and says so", async () => {
    captureStateAtProvider.mockResolvedValue("not-captured");

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("never taken");
    expect(messageOf(res)).not.toContain("could not be read");
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("refuses on a rail with no capture check by naming the rail, not an outage", async () => {
    captureStateAtProvider.mockResolvedValue("not-supported");

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("Paymob");
    expect(messageOf(res)).toContain("not implemented");
    expect(messageOf(res)).not.toContain("could not be read");
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("completes when the provider reports the payment succeeded, and the claim still clears the stamp", async () => {
    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [, , data, method, statuses, options] = completeOrders.mock.calls[0];
    expect(data.status).toBe("Paid");
    // The stamp is cleared in the same claim that takes the stock, and the caller is the one
    // allowed to claim a stamped order.
    expect(data.needsReconciliationAt).toBeNull();
    expect(method).toBe("Credit Card");
    expect(statuses).toEqual(["pending_payment", "abandoned"]);
    expect(options).toEqual({ claimStampedOrder: true, stockOnly: true });
  });

  it("completes a cash order without asking any provider", async () => {
    captureStateAtProvider.mockResolvedValue("not-applicable");
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({ paymentMethod: "Cash on Delivery", paymentIntentId: null }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(completeOrders).toHaveBeenCalledTimes(1);
  });

  it("does not ask for a capture state on any other stamped row", async () => {
    // The regression that matters: a guard on every stamped row would refuse work the
    // queue exists to do. Both of these complete exactly as they did before.
    for (const reason of [DEFAULT_RECONCILIATION_REASON, LOST_CLAIM_RECONCILIATION_REASON]) {
      jest.clearAllMocks();
      refundStateAtProvider.mockResolvedValue("none");
      captureStateAtProvider.mockResolvedValue("unknown");
      db.orders.findUnique.mockResolvedValue(stampedOrder({ reconciliationReason: reason }));
      db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
      db.stock_reservations.findMany.mockResolvedValue([]);
      db.stock_reservations.updateMany.mockResolvedValue({ count: 1 });
      db.products.findUnique.mockResolvedValue({ id: "p1" });
      db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);
      db.$runCommandRaw.mockResolvedValue({ n: 1, ok: 1, cursor: { firstBatch: [] } });
      db.$transaction.mockImplementation(async (fn: any) => fn(db));
      completeOrders.mockImplementation(async (orders: any[]) => orders);

      const { res } = await call();

      expect([reason.slice(0, 20), res.status.mock.calls[0][0]]).toEqual([reason.slice(0, 20), 200]);
      expect([reason.slice(0, 20), captureStateAtProvider.mock.calls.length]).toEqual([
        reason.slice(0, 20),
        0,
      ]);
      expect([reason.slice(0, 20), completeOrders.mock.calls.length]).toEqual([reason.slice(0, 20), 1]);
    }
  });

  it("asks for a capture state when the kind says completion_refused and the sentence was edited", async () => {
    // Row 1189. The guard reads the kind now. Before it existed the sentence was the whole
    // match, so an edit to the wording turned this guard off without a single writer
    // changing - and the order completed with nobody having asked the provider anything.
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "completion_refused",
        reconciliationReason: "An older wording of the same fact.",
      }),
    );
    captureStateAtProvider.mockResolvedValue("not-captured");

    const { res } = await call();

    expect(captureStateAtProvider).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(completeOrders).not.toHaveBeenCalled();
  });
});

describe("clearing a row the expiry sweep stamped (row 1193)", () => {
  // The sweep stamps a `pending_payment` order, which is one of the statuses this clear
  // accepts, and it stamps it without establishing that money was taken. These cases run the
  // clear itself, on the status the sweep actually writes, with a Stripe order and no refunds
  // so the refund question comes back "none" and the capture question is what decides.

  it("refuses a row whose payment the provider still reported as live, before it asks anything", async () => {
    captureStateAtProvider.mockResolvedValue("not-captured");
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        status: "pending_payment",
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("decided on the expiry queue");
    expect(messageOf(res)).toContain("stamp is still on it");
    // The rule, decided: this queue never completes an expiry row, so the provider is not asked
    // at all. Asking first made the capture answer decide something it does not decide.
    expect(captureStateAtProvider).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("refuses a row whose provider could not be asked, for the same reason and the same way", async () => {
    captureStateAtProvider.mockResolvedValue("unknown");
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        status: "pending_payment",
        reconciliationKind: "provider_unreachable_at_expiry",
        reconciliationReason: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("decided on the expiry queue");
    expect(captureStateAtProvider).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("refuses an expiry row the provider reports as captured, because this queue does not own it", async () => {
    // This replaces a case that asserted the opposite. The completion arm it pinned could not be
    // reached from any screen - the queue withholds the control for both expiry kinds - and a row
    // whose payment later succeeds is completed by the webhook, which leaves this stamp where it
    // is. So the refusal is unconditional, the provider is not asked, and the screen and the
    // route now agree about the same row.
    captureStateAtProvider.mockResolvedValue("captured");
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("decided on the expiry queue");
    expect(captureStateAtProvider).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
  });
});

describe("the reason that scopes the guard", () => {
  it("matches only its own sentence, trimmed", () => {
    expect(isCompletionRefusedReconciliationReason(COMPLETION_REFUSED_RECONCILIATION_REASON)).toBe(true);
    expect(isCompletionRefusedReconciliationReason(`  ${COMPLETION_REFUSED_RECONCILIATION_REASON}  `)).toBe(
      true,
    );
    expect(isCompletionRefusedReconciliationReason(DEFAULT_RECONCILIATION_REASON)).toBe(false);
    expect(isCompletionRefusedReconciliationReason(LOST_CLAIM_RECONCILIATION_REASON)).toBe(false);
    expect(isCompletionRefusedReconciliationReason(null)).toBe(false);
    expect(isCompletionRefusedReconciliationReason(undefined)).toBe(false);
    expect(isCompletionRefusedReconciliationReason("")).toBe(false);
  });

  // The money reviewer's two findings on the first wording, pinned so they cannot come back.
  it("claims neither that the money was taken nor a second action the screen does not have", () => {
    // Two arms kept nothing - no payment intent, and a provider reporting the payment was
    // not captured - so a sentence saying the case kept the money sends an operator pressing
    // a button that answers "the payment was never taken".
    expect(COMPLETION_REFUSED_RECONCILIATION_REASON).not.toMatch(/kept this order's money/i);
    // The queue's only action is Complete order; offering a cancel sends an operator looking
    // for one that does not exist. When the route gains it, this line changes with it.
    expect(COMPLETION_REFUSED_RECONCILIATION_REASON).not.toMatch(/cancel/i);
    // What it does say, and what is true on every arm.
    expect(COMPLETION_REFUSED_RECONCILIATION_REASON).toContain("no refund was owed");
    expect(COMPLETION_REFUSED_RECONCILIATION_REASON).toContain("nothing was completed and nothing refunded");
    expect(COMPLETION_REFUSED_RECONCILIATION_REASON).toContain("a person decides what happens to it");
  });
});
