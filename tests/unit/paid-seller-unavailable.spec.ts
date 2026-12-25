// A seller blocked or deleted between checkout start and payment must not end
// up with a paid order nobody can fulfil: the buyer is refunded and told.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  // The version the order's row moves to: the row carries 1, so the write lands on 2, and a second
  // write in the same case lands on the next number. Keyed by the order the command names.
  const orderVersions = new Map<string, number>();
  const versionMove = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
    orderVersions.set(String(orderId), next);
    return { value: { stateVersion: next }, ok: 1 };
  };
  return {
  __esModule: true,
  // Exposed so a case can put the row back where it starts: the writer refuses a reply that is not
  // the number its own read computed, and this store outlives every case in the file.
  __orderVersions: orderVersions,
  default: {
    $runCommandRaw: jest.fn(async (command: any) => versionMove(command)),
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    $transaction: jest.fn(),
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
    // The succeeded handler asks what the session still holds before completing.
    stock_reservations: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
  },
  };
});

const completeOrders = jest.fn();
const tellBuyerAboutTheRefund = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: (...a: any[]) => tellBuyerAboutTheRefund(...a),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

const processRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import redis from "@packages/libs/redis";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";
import { providerCloseNeedsNoRefundRecord } from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";
import type { RefundWriterIdentity } from "../../apps/order-service/src/utils/order-refund-record";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


const db = prisma as any;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const orderWith = (seller: Record<string, boolean>) => ({
  id: "o1",
  status: "pending_payment",
  total: 300,
  items: [],
  shop: { sellerId: "seller-1", sellers: seller },
});

const run = async () => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_s1",
    type: "payment_intent.succeeded",
    data: { object: { id: "pi_1", metadata: { sessionId: "session-1", userId: "user-1" } } },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res };
};

const versionsOf = () => (require("@packages/libs/prisma") as any).__orderVersions as Map<string, number>;

beforeEach(() => {
  resetRawCommandDoubles();
  versionsOf().clear();
  jest.clearAllMocks();
  // Every state write claims one row and reads back the seq it landed on.
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  if (!db.orders.findUnique?.mockResolvedValue) {
    // The row follows its own writes, the way the server's does: the store above is the version this
    // order has reached, so a second write in one case reads the number the first landed on.
    db.orders.findUnique = jest.fn(async (args: any) => ({
      stateVersion: versionsOf().get(String(args?.where?.id ?? "order")) ?? 1,
    }));
  }
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
});

describe("a seller who is blocked or deleted by the time the payment lands", () => {
  it("refunds, cancels and does not complete the order", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);

    const { res } = await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(processRefund).toHaveBeenCalledWith(
      // A real order id, so a refund that reached Stripe is attributable to this order.
      expect.objectContaining({ paymentIntentId: "pi_1", total: 0, id: "o1" }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    // Claimed per order, so only the run that closes an order releases its stock.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: {
        id: "o1",
        status: "pending_payment",
        // The figure this write records is only safe over the one it read: the fixture row has no
        // refund marker, so the pin's absent-column arm is what it matches.
        AND: [
          // The guard the close carries, through the shared function rather than a copy of its
          // document: no record at all, or this run's own pending obligation on a row with no figure.
          providerCloseNeedsNoRefundRecord(expect.any(String) as unknown as RefundWriterIdentity),
          { OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }] },
        ],
      },
      data: expect.objectContaining({ status: "Cancelled", refundStatus: "refunded", paymentIntentId: "pi_1" }),
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  // Row 583: see replaced-session-refund.spec.ts. The refund here is of the whole payment
  // too, so one order with a refund already on record stops it before the provider is asked.
  it.each([
    ["a hand payout waiting", { refundStatus: "manual_pending", refundOwedMinor: 30000 }],
    ["a refund the provider is retrying", { refundStatus: "pending", refundedMinor: 30000 }],
    ["a refund already settled", { refundStatus: "refunded", refundedMinor: 30000 }],
    ["an amount refunded with no status", { refundedMinor: 5000 }],
  ])("refunds nothing and closes nothing over %s", async (_name, record) => {
    db.orders.findMany.mockResolvedValue([
      { ...orderWith({ isBlocked: true, isDeleted: false }), ...record },
    ]);

    const { res } = await run();

    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    expect(tellBuyerAboutTheRefund).not.toHaveBeenCalled();
    // The refusal is audible HERE, and this is the case that holds it: the gate that returns before
    // the claim logs the ids and tells an admin, which is what the claim's own branch used to claim
    // for itself from a place it could never run.
    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "A payment would refund money already dealt with",
        message: expect.stringContaining("o1"),
      }),
    });
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_s1", "needs-reconciliation", "EX", 86400);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("apologises to the buyer with the seller-unavailable email", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: false, isDeleted: true })]);

    await run();

    expect(tellBuyerAboutTheRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        template: "order-cancelled-seller-unavailable",
        reason: "seller-unavailable",
        amount: 300,
      }),
    );
  });

  it("tells an admin, and keeps a failed refund visible", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);
    processRefund.mockRejectedValue(new Error("stripe down"));

    await run();

    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
    const titles = db.notifications.create.mock.calls.map((c: any) => c[0].data.title);
    expect(titles).toContain("Paid order cancelled: seller unavailable");
  });

  it("tells the buyer a pending refund is pending, not unconfirmed", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);
    processRefund.mockResolvedValue({
      refunded: false,
      pending: true,
      message: "Stripe accepted the refund and it is still pending; it has not settled yet.",
    });

    await run();

    expect(tellBuyerAboutTheRefund).toHaveBeenCalledWith(
      expect.objectContaining({ refunded: false, refundPending: true, reason: "seller-unavailable" }),
    );
    // The order still records the refund as unsettled, which the sweep picks up.
    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
  });

  it("tells the buyer a hand refund has to be finished by hand", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);
    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      message: "Paymob refund not yet implemented — process manually.",
    });

    await run();

    expect(tellBuyerAboutTheRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        refunded: false,
        refundManual: true,
        reason: "seller-unavailable",
        // No subject here: the call site stopped overriding it, so the arm's subject
        // is named inside tellBuyerAboutTheRefund. That mapping is pinned where the
        // real sender runs, in out-of-stock-refund.spec.ts.
      }),
    );
  });

  it("completes normally when the seller is fine", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: false, isDeleted: false })]);

    await run();

    expect(processRefund).not.toHaveBeenCalled();
    expect(completeOrders).toHaveBeenCalledTimes(1);
  });
});

// The same pair as the replaced-session close: this path also refunds the whole intent
// and also wrote refundRecord(true, total) with no marker, so the row said the refund
// settled and could not say how much moved.
describe("what the seller-unavailable close writes about the money", () => {
  it("writes the settled figure with the status", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);

    await run();

    const write = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((call: any) => call?.data?.status === "Cancelled");
    expect(write.data).toMatchObject({
      refundStatus: "refunded",
      refundedMinor: 300_00,
      refundSettledMinor: 300_00,
      refundSettledBaseMinor: 0,
    });
    expect(write.data.refundSettledAt).toBeInstanceOf(Date);
  });

  // The column moved and the log did not hear about it. What this case would see without the
  // append: nothing, which is the state this close was in before it.
  it("appends the settled movement to the order's log", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);

    await run();

    const settled = db.order_events.create.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settled.map((data: any) => [data.data.amountMinor, data.data.full])).toEqual([[300_00, true]]);
    // This fixture's provider answer names no refund id, so the event is keyed by the figures the
    // write moved rather than by an id - the same fallback the row's own record takes.
    expect(settled[0].data.refundKey).toBeNull();
  });

  // The one case that can tell the two figures apart. Every other arm fixture starts at marker 0,
  // where the record's settled figure and the order's total are the same number - so an arm that
  // passed the total instead of the record's figure would pass them all, and a row that had already
  // settled part of its money would fold two movements into one.
  //
  // What it pins, driven rather than assumed: forcing the arm's `markerBeforeMinor` to 0 reds this
  // case and nothing else, because the append then carries the whole 300_00 instead of the 180_00
  // that moved.
  //
  // What it cannot pin, and the honest limit: passing `orderTotalMinor(order.total)` as
  // `markerAfterMinor` does NOT red it, here or in any other case. On these four arms the settled
  // record's figure is always the order's total - they settle the whole remaining money - so the
  // increment computed from either is the same number. That makes the choice of the record over the
  // total correct by construction on these paths rather than something a case can distinguish; the
  // place it would matter is an arm that settles part of a row, and none of the four does.
  it("appends the movement, not the total, on a row that had already settled part of its money", async () => {
    // `orderWith` takes the seller's flags, not the row's fields - the marker goes on the row.
    db.orders.findMany.mockResolvedValue([
      { ...orderWith({ isBlocked: true, isDeleted: false }), refundSettledMinor: 120_00 },
    ]);

    await run();

    const settled = db.order_events.create.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data?.kind === "refund_settled");
    expect(settled).toHaveLength(1);
    expect(settled[0].data.amountMinor).toBe(180_00);
    expect(settled[0].data.full).toBe(true);
    // And the row still lands on its total, so the two figures agree once the movement is added.
    const write = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((call: any) => call?.data?.status === "Cancelled");
    expect(write.data.refundSettledMinor).toEqual({ increment: 180_00 });
  });
});
