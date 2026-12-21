// Row 1184: the clear action, on a row a refused completion stamped.
//
// The case recorded why it could not complete the order without ever asking the provider
// whether the money was taken, so the action a person takes here must ask before it turns
// the row into a sale. Scoped to that one reason: every other stamped row is money the
// platform already holds and completes exactly as before, which is the regression this
// file's last two cases exist for.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn() },
    products: { findMany: jest.fn(), findUnique: jest.fn() },
    stock_reservations: { findMany: jest.fn(), updateMany: jest.fn() },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    reconciliation_work_items: { updateMany: jest.fn() },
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

// The controller builds its own logger from the structured logger, not from ./shared, so the
// mock above never sees a line this route writes. Without this the warning below could only be
// observed through console.log, which the structured logger reaches only when sending a log
// throws - a case asserting on the shared mock would pass with the gate present and with it
// deleted.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});

const refundStateAtProvider = jest.fn();
// Rows 1190/1196: the route reads the full reading, which carries why a question could not
// be answered and the provider's amount when the money came back in part. Each case below
// names a state, so the reading is built from it unless the case names a reading of its own.
const refundReadingDefault = async (order: any) => {
  const state = await refundStateAtProvider(order);
  // A case that names the old flat "unknown" means the read failed: that is the cause the
  // classification separates out, and it keeps every case below saying one thing.
  return state === "unknown" ? { state: "unaskable", why: "provider_read_failed" } : { state };
};
const refundReadingAtProvider: jest.Mock = jest.fn(refundReadingDefault);
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: (...a: any[]) => refundReadingAtProvider(...a),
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

// The version the order's row moves to, kept per order: the row carries 1, so the write lands on
// 2, and a second write in the same case lands on the next number. Keyed by the order the command
// names, so two orders in one case do not share a number.
const orderVersions = new Map<string, number>();
// The row these fixtures carry holds version 1 until a write moves it, so a case that clears twice
// reads the number its first clear landed on rather than 1 again - which is what the server does,
// and what keeps the second reply from looking like another writer's move.
const rowVersionOf = (orderId: unknown) => orderVersions.get(String(orderId)) ?? 1;
const versionMove = (command: any) => {
  const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
  const next = rowVersionOf(orderId) + 1;
  orderVersions.set(String(orderId), next);
  return { value: { stateVersion: next }, ok: 1 };
};

const db = prisma as any;
// The transaction handle is its own object so a case can tell a write that went through the
// transaction from one that reached prisma directly. The clear's refund arm must use the first.
const txClient = {
  // The version move is a raw command on the handle the write went through, like every other
  // statement in this transaction.
  $runCommandRaw: jest.fn(async (command: any) => (command?.findAndModify ? versionMove(command) : { cursor: { firstBatch: [] }, ok: 1 })),
  order_events: { findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
  orders: { updateMany: jest.fn() , findUnique: jest.fn(async (args: any) => ({ stateVersion: rowVersionOf(args?.where?.id) })) },
  reconciliation_work_items: { updateMany: jest.fn() },
  // The audit row is part of this commit (row 1247), so it is written through the
  // transaction handle rather than the untransacted client.
  audit_logs: { create: jest.fn().mockResolvedValue({}) },
};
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
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  // This file answers the version move itself, from a map of its own, so the helper's reset does not
  // reach it: without this the map keeps climbing across cases while each case's row read starts again
  // at 1, and the writer refuses a reply past the number it computed.
  orderVersions.clear();
  jest.clearAllMocks();
  // clearAllMocks clears calls, not implementations, so a case that names its own reading
  // would hand it to every case after it. Re-install the derived default, which reads
  // refundStateAtProvider and so keeps each case saying one thing.
  refundReadingAtProvider.mockImplementation(refundReadingDefault);
  refundStateAtProvider.mockResolvedValue("none");
  captureStateAtProvider.mockResolvedValue("captured");
  db.orders.findUnique.mockResolvedValue(stampedOrder());
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
  db.stock_reservations.findMany.mockResolvedValue([]);
  db.stock_reservations.updateMany.mockResolvedValue({ count: 1 });
  db.products.findUnique.mockResolvedValue({ id: "p1" });
  db.products.findMany.mockResolvedValue([{ id: "p1", stock: 3 }]);
  db.$runCommandRaw.mockResolvedValue({ n: 1, ok: 1, value: { stateVersion: 1 }, cursor: { firstBatch: [] } });
  db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(txClient)));
  txClient.orders.updateMany.mockResolvedValue({ count: 1 });
  // No expiry row for these fixtures unless a case says so: a case that expects a close sets the
  // count itself, so the default cannot let one pass without a row to close.
  txClient.reconciliation_work_items.updateMany.mockResolvedValue({ count: 0 });
  completeOrders.mockImplementation(async (orders: any[]) => orders);
  db.reconciliation_work_items.updateMany.mockResolvedValue({ count: 0 });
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
    expect(txClient.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses on a payment the provider says was never taken, and says so", async () => {
    captureStateAtProvider.mockResolvedValue("not-captured");

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("never taken");
    expect(messageOf(res)).not.toContain("could not be read");
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("refuses an order with no intent, without saying the provider answered about one", async () => {
    // Row 1301: the clear route answered this row with the "never taken" sentence, which reports
    // what the provider said about an intent. This order has none, so it was never asked.
    captureStateAtProvider.mockResolvedValue("no-intent");

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("no payment intent");
    expect(messageOf(res)).not.toContain("does not report its intent as succeeded");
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
      db.$runCommandRaw.mockResolvedValue({ n: 1, ok: 1, value: { stateVersion: 1 }, cursor: { firstBatch: [] } });
      db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(txClient)));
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

  // Row 1191, and the reason this guard exists at all. The refund question used to run
  // first, so a completion-refused row whose refund question could not be put was refused
  // with "the refund question could not be established" and never reached the capture
  // guard - and "the payment was never taken", which settles both questions, never reached
  // an operator on the rows that most need it. Put the refusal back above the guard and
  // this case fails: captureStateAtProvider is never called and the message is the refund
  // sentence.
  it("asks whether the money was taken before refusing on a refund question that could not be put", async () => {
    refundReadingAtProvider.mockResolvedValue({ state: "unaskable", why: "provider_read_failed" });
    captureStateAtProvider.mockResolvedValue("not-captured");

    const { res } = await call();

    expect(captureStateAtProvider).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("never taken");
    expect(messageOf(res)).not.toContain("could not be established");
    expect(completeOrders).not.toHaveBeenCalled();
  });

  // The other half of the same order. On a rail that can answer neither question, one
  // refusal names both: a refund sentence on its own sends the operator to look for a
  // refund listing the rail does not have, and leaves the capture answer unsaid.
  it("names both open questions in one refusal when the rail can answer neither", async () => {
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({ paymentMethod: "Paymob", paymentIntentId: null }),
    );
    refundReadingAtProvider.mockResolvedValue({
      state: "unaskable",
      why: "rail_without_a_refund_listing",
    });
    captureStateAtProvider.mockResolvedValue("not-supported");

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("Paymob");
    expect(messageOf(res)).toContain("refund listing");
    expect(messageOf(res)).toContain("not implemented");
    expect(completeOrders).not.toHaveBeenCalled();
  });

  // The guard's reach, pinned from the other side: a refusal that answers the refund
  // question is not reordered behind the capture question, and capture is not asked at
  // all. Without this, "ask capture first" could become "ask capture always".
  it("does not ask the capture question when the refund answer already decides the row", async () => {
    refundReadingAtProvider.mockResolvedValue({
      state: "partial",
      settledMinor: 10000,
      liveMinor: 10000,
      expectedMinor: 45000,
    });

    const { res } = await call();

    expect(captureStateAtProvider).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("came back in part");
    expect(completeOrders).not.toHaveBeenCalled();
    expect(txClient.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
    expect(db.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
  });

  // Row 1196. The live-partial shape: the provider holds this order's money in an amount,
  // and the state used to be flattened to "unknown" before the sentence was chosen, so the
  // operator was told the provider's figure could not be established while the provider was
  // holding it. Flatten it again and this case fails on both counts: the message loses the
  // figure and comes back with "could not be established".
  it("states the provider's figure when the money came back in part", async () => {
    refundReadingAtProvider.mockResolvedValue({
      state: "partial",
      settledMinor: 10000,
      liveMinor: 10000,
      expectedMinor: 45000,
    });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("100.00 EGP of the 450.00 EGP taken");
    expect(messageOf(res)).not.toContain("could not be established");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    expect(txClient.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
    expect(db.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
  });

  // Row 1195. The arm order is behaviour, not preference: a completion-refused row whose
  // money the provider reports refunded in full closes as Cancelled, and the capture
  // question is never put to a provider whose answer cannot change that. No shipped case
  // covered this combination, so moving the capture guard above the refunded-in-full arm
  // left the suite green. Move it and this case fails: 409 instead of 200, and capture
  // asked once.
  it("closes a completion-refused row the provider reports refunded in full, without asking capture", async () => {
    refundReadingAtProvider.mockResolvedValue({ state: "succeeded" });
    captureStateAtProvider.mockResolvedValue("unknown");
    txClient.orders.updateMany.mockResolvedValue({ count: 1 });

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(messageOf(res)).toContain("closed as Cancelled");
    expect(captureStateAtProvider).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    // The order and its queue row are one commit: the write must go through the transaction handle,
    // not straight to prisma.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    const write = txClient.orders.updateMany.mock.calls[0][0];
    expect(write.data.status).toBe("Cancelled");
    expect(write.data.needsReconciliationAt).toBeNull();
    expect(write.data.refundedMinor).toBe(45000);
    expect(write.data.refundStatus).toBe("refunded");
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

  // The arm order on this shape is behaviour, not preference: an expiry row whose refund answer is
  // a refusal that answers the refund question gets the expiry sentence, because the refund
  // question is not this row's question and the refund queue owns nothing about it. Resolve the
  // rebase the other way and this case fails on both counts - the message loses the expiry sentence
  // and comes back with the refund one.
  it("gives an expiry row the expiry sentence, not the refund one, when the refund answer is a refusal", async () => {
    refundReadingAtProvider.mockResolvedValue({
      state: "partial",
      settledMinor: 10000,
      liveMinor: 10000,
      expectedMinor: 45000,
    });
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(messageOf(res)).toContain("decided on the expiry queue");
    expect(messageOf(res)).not.toContain("came back in part");
    expect(captureStateAtProvider).not.toHaveBeenCalled();
    // A refusal closed nothing, so no queue row was closed either. Asserted rather than left to
    // absence: a close that appeared on this path would still return 409 with the same sentence.
    expect(txClient.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
    expect(db.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
  });

  // Row 1193, the other direction from 1224: the full-refund close is the one real exit an expiry
  // row has, and it settles the money, so the queue's row must not stay undecided behind a closed
  // order. Delete the close and this case fails with the row never written.
  it("closes the expiry row when the money came back in full, so the queue does not keep it open", async () => {
    refundReadingAtProvider.mockResolvedValue({ state: "succeeded" });
    txClient.orders.updateMany.mockResolvedValue({ count: 1 });
    txClient.reconciliation_work_items.updateMany.mockResolvedValue({ count: 1 });
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    const close = txClient.reconciliation_work_items.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.where?.subjectId === "order-1",
    );
    // One commit, and the row is closed inside it rather than after it.
    expect(db.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
    expect(close).toBeDefined();
    expect(close?.[0]?.where).toEqual(
      expect.objectContaining({ queue: "order_expiry", subjectId: "order-1" }),
    );
    expect(close?.[0]?.data?.decision).toBe("payment_refunded");
    expect(close?.[0]?.data?.decidedByType).toBe("system:refunded-in-full");
    expect(close?.[0]?.data?.decidedBy).toBeUndefined();
    expect(close?.[0]?.data?.decidedAt).toBeInstanceOf(Date);
    // The note is the one the arm produced, not a sentence the close composed: it names the
    // provider's answer and the figure that arm carries, so passing the wrong arm's note fails here
    // rather than passing on a shared figure.
    expect(String(close?.[0]?.data?.decisionNote)).toContain(
      "The payment provider shows this order's payment refunded in full (450.00 EGP).",
    );
  });

  // The provider arm quotes the figure the order's own write keeps, which is the larger of the two:
  // an order that already records more back than it charged must not read "450.00 EGP" on the queue
  // row beside "500.00 EGP" on the order.
  it("quotes the order's larger figure when the provider says the refund succeeded on an over-refunded order", async () => {
    refundStateAtProvider.mockResolvedValue("succeeded");
    txClient.orders.updateMany.mockResolvedValue({ count: 1 });
    txClient.reconciliation_work_items.updateMany.mockResolvedValue({ count: 1 });
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
        refundStatus: "refunded",
        refundedMinor: 50000,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    const close = txClient.reconciliation_work_items.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.where?.subjectId === "order-1",
    );
    expect(String(close?.[0]?.data?.decisionNote)).toContain(
      "The payment provider shows this order's payment refunded in full (500.00 EGP).",
    );
  });

  // The other arm, and the reason the note is passed through rather than composed: when the order's
  // own record is what decided the row, the note says so and carries the record's figure. A sentence
  // written inside the close could only be true of one of these two.
  it("carries the record's own note, with the record's figure, when the record is what closed the row", async () => {
    refundStateAtProvider.mockResolvedValue("none");
    txClient.orders.updateMany.mockResolvedValue({ count: 1 });
    txClient.reconciliation_work_items.updateMany.mockResolvedValue({ count: 1 });
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
        refundStatus: "refunded",
        refundedMinor: 50000,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(200);
    const close = txClient.reconciliation_work_items.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.where?.subjectId === "order-1",
    );
    const note = String(close?.[0]?.data?.decisionNote);
    expect(note).toContain("The order records 500.00 EGP refunded of the 450.00 EGP charged.");
    expect(note).not.toContain("payment provider");
  });

  it("closes nothing when the order's own write matched nothing, because the row goes with the order", async () => {
    refundReadingAtProvider.mockResolvedValue({ state: "succeeded" });
    txClient.orders.updateMany.mockResolvedValue({ count: 0 });
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
      }),
    );

    const { res } = await call();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(txClient.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
    expect(db.reconciliation_work_items.updateMany).not.toHaveBeenCalled();
  });

  // The gate's own case. Measured before it existed: with `&& onTheExpiryQueue` deleted from the
  // warning condition, five suites and 81 tests stayed green, so the predicate could be removed
  // with nothing to answer to. Both sides run here, because a not-called on its own stays green
  // if the block is deleted instead of gated.
  it("warns about a missing queue row only on a clear the order was on the expiry queue for", async () => {
    const warning = (globalThis as any).__logger.warning;
    refundReadingAtProvider.mockResolvedValue({ state: "succeeded" });
    txClient.orders.updateMany.mockResolvedValue({ count: 1 });
    txClient.reconciliation_work_items.updateMany.mockResolvedValue({ count: 0 });

    const notExpiry = await call();

    // A completion-refused row refunded in full: the order closed, no row went with it, and this
    // order was never on the expiry queue - the ordinary shape on every other kind, and not a
    // line worth writing.
    expect(notExpiry.res.status).toHaveBeenCalledWith(200);
    expect(txClient.reconciliation_work_items.updateMany).toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();

    // The same clear on an expiry row, which is the state the line exists for.
    warning.mockClear();
    db.orders.findUnique.mockResolvedValue(
      stampedOrder({
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
      }),
    );

    const expiry = await call();

    expect(expiry.res.status).toHaveBeenCalledWith(200);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("no undecided expiry queue row was closed with it"),
    );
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
