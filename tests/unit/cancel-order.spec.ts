// Cancelling an order: paid and pending cash on delivery orders, stock given back, refund failures.
import { refundedCardSentence, refundedSettledSentence, refundedSettledTitle } from "../../packages/utils/refund-copy";
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));

const tx = {
  order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
  orders: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
  products: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  coupon_redemptions: {
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn().mockResolvedValue(null),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    create: jest.fn().mockResolvedValue({}),
    // The take-back reads the rows that justify a use before it moves the count:
    // the redemption the undo just put back is one of them.
    count: jest.fn().mockResolvedValue(1),
  },
  coupon_claims: { count: jest.fn().mockResolvedValue(0) },
  discount_codes: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
  coupon_user_usage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },

  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },};
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn((fn: any) => fn(tx)),
    orders: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn().mockResolvedValue({}) },
    order_items: { findMany: jest.fn() },
    shops: { findUnique: jest.fn().mockResolvedValue({ sellerId: "seller-1", name: "shop" }) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
    // The cancel route now reads the order's log (order-cancel-refund-on-record.ts). These fixtures
    // carry no events, so an empty log is the answer a real empty log gives.
    order_events: { findMany: jest.fn().mockResolvedValue([]) },

    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },},
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});
const processRefund = jest.fn();
const refundAlreadyIssued = jest.fn();
const refundStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: (...a: any[]) => refundAlreadyIssued(...a),
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
}));

import prisma from "@packages/libs/prisma";

import { cancelOrder } from "../../apps/order-service/src/controllers/order";
import {
  chargebackLossAbsentWhere,
  chargebackLossRecordedWhere,
} from "@packages/utils/reconciliation-chargeback";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
// The number the notices name the order by. A row without one prints the six-character
// fragment instead, which is the fallback for a database before the backfill - not what a
// seeded row should be asserting against.
const baseOrder = { id: oid, orderNumber: "ORD-1042", userId: "user-1", isDeleted: false, total: 100, paymentIntentId: null, deliveryStatus: null };

beforeEach(() => {
  jest.clearAllMocks();
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // Every test starts from a coupon write that lands, so a previous test's
  // compare-and-set failure cannot leak into the next one.
  tx.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  // No redemption row for this order is there unless a test puts one there, so
  // the undo's "already written?" read starts from the clean case.
  tx.coupon_redemptions.findFirst.mockResolvedValue(null);
  processRefund.mockResolvedValue({ refunded: false, message: "ok" });
  refundAlreadyIssued.mockResolvedValue("not-issued");
  refundStateAtProvider.mockResolvedValue("none");
});

const run = async (order: any) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await cancelOrder({ params: { orderId: oid }, user: { id: "user-1" } } as any, res, next);
  return { res, next };
};

describe("cancelOrder", () => {
  it("cancels a pending cash on delivery order and gives the stock back", async () => {
    const { res } = await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.products.updateMany).toHaveBeenCalledWith({
      where: { id: "p1", totalSales: { gte: 2 } },
      data: { stock: { increment: 2 }, totalSales: { decrement: 2 } },
    });
  });

  it("cancels a paid order", async () => {
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(processRefund).toHaveBeenCalled();
  });

  it("clears the claim's note when the refund settles on the way out", async () => {
    // The cancellation claim writes "pending" and the sentence that explains it.
    // A refund that comes back settled must not keep a sentence about waiting.
    processRefund.mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." });
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    expect(res.status).toHaveBeenCalledWith(200);
    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(data.refundStatus).toBe("refunded");
    expect(data.refundNote).toBeNull();
    expect(data.refundOwedMinor).toBeNull();
  });

  it("retries the claim when the lost race is a driver code 112 with no message", async () => {
    // The claim is retried once on a conflict. A 112 is the driver's own spelling of the same
    // fact and it carries no message, so a predicate that reads only P2034 or the text refuses
    // it and the cancel answers 409 for a race a retry wins. This is the site where the
    // difference between the shared predicate and the narrow copy it replaced is pinned.
    processRefund.mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." });
    db.$transaction.mockRejectedValueOnce({ code: 112 });

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("carries the buyer's outcome in the refund it returns when the record write failed (row 599)", async () => {
    // The refund landed and the order's record of it did not. The toast then says
    // the refund is being confirmed, and the page builds its refund line from this
    // object - so if the object still said `refunded` the screen would carry both
    // sentences at once.
    processRefund.mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." });
    db.orders.updateMany.mockRejectedValueOnce(new Error("write conflict"));

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    // The toast no longer says the refund was issued: the row does not carry it, so
    // the sentence says the record is what is missing.
    expect(body.message).not.toMatch(/issued to your payment method/i);
    expect(body.message).toMatch(/not been recorded/i);
    expect(body.refund.refunded).toBe(true);
    expect(body.refund.buyerOutcome).toBe("pending");
  });

  it("leaves the refund it returns alone when the record was written (row 599)", async () => {
    processRefund.mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." });

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    const body = res.json.mock.calls[0][0];
    expect(body.refund.refunded).toBe(true);
    expect(body.refund.buyerOutcome).toBeUndefined();
  });

  it("refuses a buyer cancelling an order that is not theirs", async () => {
    // The ownership guard is the only thing standing between a signed-in buyer
    // and anyone else's paid order, and it is conditional on the operator flag.
    // Here the caller is not the owner: nothing moves.
    const { res } = await run({
      ...baseOrder,
      userId: "someone-else",
      status: "Paid",
      paymentMethod: "Credit Card",
    });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(processRefund).not.toHaveBeenCalled();
  });

  it("lets the buyer cancel their own order", async () => {
    // The other arm of the same guard: the owner is allowed through.
    const { res } = await run({
      ...baseOrder,
      userId: "user-1",
      status: "Paid",
      paymentMethod: "Credit Card",
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
  });

  it("refuses a pending order that is not cash on delivery", async () => {
    const { next } = await run({ ...baseOrder, status: "Pending", paymentMethod: "Credit Card" });
    expect(next).toHaveBeenCalled();
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an order that is already packed", async () => {
    const { next } = await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery", deliveryStatus: "Packed" });
    expect(next).toHaveBeenCalled();
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("claims the cancellation before it refunds", async () => {
    const calls: string[] = [];
    tx.orders.updateMany.mockImplementation(async () => { calls.push("claim"); return { count: 1 }; });
    processRefund.mockImplementation(async () => { calls.push("refund"); return { refunded: true, message: "ok" }; });
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
    expect(calls).toEqual(["claim", "refund"]);
  });

  it("refuses to cancel an order that is already refunding or disputed", async () => {
    // A chargeback sets refundStatus "disputed". Cancelling would overwrite it
    // with "pending", refund the buyer, and the bank would take the money back
    // too - the platform pays twice for one order.
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", refundStatus: "disputed" });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(processRefund).not.toHaveBeenCalled();
  });

  it("refuses to cancel an order whose money an open case holds", async () => {
    // The case's decision is the only path allowed to refund this order. A cancel
    // here would refund under this route's key while the case refunds under its
    // own, and neither dedupes the other, so the buyer is paid twice.
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      fundsFrozenAt: new Date(),
      openCaseId: "case-1",
    });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("case is open") }),
    );
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(processRefund).not.toHaveBeenCalled();
  });

  it("refuses to cancel on the freeze alone, even before the case id is written", async () => {
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      fundsFrozenAt: new Date(),
    });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(processRefund).not.toHaveBeenCalled();
  });

  it("claims the cancellation on the delivery step it read, not just the status", async () => {
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", deliveryStatus: "Ordered" });
    const where = tx.orders.updateMany.mock.calls[0][0].where;
    // A seller marking Packed between the read and the claim must win: both
    // writes succeeding would refund the buyer and ship the goods.
    expect(where).toMatchObject({ id: oid, status: "Paid" });
    expect(where.AND).toEqual(
      expect.arrayContaining([
        { deliveryStatus: "Ordered" },
        { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] },
        // The loss question is part of the claim too: a loss landing between the
        // read and the write makes this row a different row, and this write must
        // not queue a refund on it.
        chargebackLossAbsentWhere(),
      ]),
    );
  });

  // Row 324. The claim used to write the refund fields for every cancel. A
  // Pending cash on delivery order has had nothing collected, so it must write
  // none of them. This proves the payload handed to Prisma, not what the
  // database stores: the spec mocks Prisma.
  it("writes no refund fields when it cancels a pending cash on delivery order", async () => {
    await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });
    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe("Cancelled");
    expect(data).not.toHaveProperty("refundStatus");
    expect(data).not.toHaveProperty("refundOwedMinor");
    expect(data).not.toHaveProperty("refundNote");
  });

  it("still queues the refund fields when it cancels a paid card order", async () => {
    // The control: the guard is on the payment state, not on the cancel as a whole.
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });
    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data.refundStatus).toBe("pending");
    expect(data.refundOwedMinor).toBe(10000);
    expect(data.refundNote).toEqual(expect.any(String));
  });

  it("cancels a lost-chargeback order without queueing a refund", async () => {
    // The bank returned this payment when the chargeback was lost, so the buyer
    // already has the money. Queueing a refund here asked a person, and the
    // unattended sweep, to send it a second time.
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      chargebackLostAt: new Date(),
      chargebackLostMinor: 10000,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(processRefund).not.toHaveBeenCalled();
    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe("Cancelled");
    expect(data.refundStatus).toBeNull();
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundNote).toBe(
      "No refund is owed: the buyer's bank already returned this payment when the chargeback was lost.",
    );
  });

  it("claims a lost-chargeback cancellation on the loss it read", async () => {
    // The mirror of the guard above: on a row the route read as lost, the claim
    // asks that the loss is still there. A win or a repair that cleared it between
    // the read and the write must make this match nothing rather than cancel a row
    // the decision no longer describes.
    await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      chargebackLostAt: new Date(),
      chargebackLostMinor: 10000,
    });

    const where = tx.orders.updateMany.mock.calls[0][0].where;
    expect(where.AND).toEqual(expect.arrayContaining([chargebackLossRecordedWhere()]));
    expect(where.AND).not.toEqual(expect.arrayContaining([chargebackLossAbsentWhere()]));
  });

  it("does not refund when it loses the claim", async () => {
    tx.orders.updateMany.mockResolvedValue({ count: 0 });
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(processRefund).not.toHaveBeenCalled();
  });

  it("answers 502 and undoes the cancellation and stock when the refund fails and none exists at the provider", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
    expect(res.status).toHaveBeenCalledWith(502);
    // claim, then the undo
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.orders.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "Paid", refundStatus: null }) }),
    );
    // The undo takes the stock back only as far as there is stock to take, so a
    // sale in between cannot drive it negative, and totalSales only comes back
    // down because this cancellation took it down.
    expect(tx.products.updateMany).toHaveBeenLastCalledWith({
      where: { id: "p1", stock: { gte: 2 } },
      data: { stock: { decrement: 2 }, totalSales: { increment: 2 } },
    });
  });

  it("aborts the whole undo when the stock cannot be taken back, and says the order stays cancelled", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    // Three lines: the undo restores the first, then finds nothing to take back
    // on the second, so the third must never be touched.
    db.order_items.findMany.mockResolvedValue([
      { productId: "p1", quantity: 2 },
      { productId: "p2", quantity: 1 },
      { productId: "p3", quantity: 4 },
    ]);
    // The cancel itself touches the stock first; only the undo's own writes
    // (the ones filtered by `stock`) are what this test is about.
    tx.products.updateMany.mockImplementation(async ({ where }: any) =>
      where.id === "p2" && where.stock ? { count: 0 } : { count: 1 },
    );

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });

    expect(res.status).toHaveBeenCalledWith(502);
    // The throw stops the loop, and the transaction rolls back rather than
    // leaving an order that was reverted with its stock never restored.
    const undoWrites = tx.products.updateMany.mock.calls
      .map((c: any) => c[0].where)
      .filter((w: any) => w.stock);
    expect(undoWrites.map((w: any) => w.id)).toEqual(["p1", "p2"]);
    expect(res.json.mock.calls[0][0].message).toMatch(/stays cancelled/i);
  });

  it("puts the coupon use back when the cancellation is undone", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    tx.coupon_redemptions.findMany.mockResolvedValue([{ couponId: "code-1", createdAt: new Date("2026-01-01") }]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.findUnique.mockResolvedValue({ usedCount: 4, maxUses: 10 });

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    expect(res.status).toHaveBeenCalledWith(502);
    // the cancel gave the use back, off the coupon row the use names
    expect(tx.discount_codes.updateMany).toHaveBeenCalledWith({
      where: { id: "code-1", usedCount: { gte: 1 } },
      data: { usedCount: { decrement: 1 } },
    });
    // and the undo takes it up again, on the code it came from
    expect(tx.discount_codes.updateMany).toHaveBeenLastCalledWith({
      where: { id: "code-1", usedCount: 4 },
      data: { usedCount: { increment: 1 } },
    });
    expect(tx.coupon_redemptions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ couponId: "code-1", userId: "user-1", orderId: oid }),
    });
    // The buyer's allowance followed the row both ways: the cancel gave the use
    // back, and the undo took it again. Without the first the buyer's code stays
    // spent, and without the second the restored order holds a use the allowance
    // does not know about.
    expect(tx.coupon_user_usage.updateMany).toHaveBeenCalledWith({
      where: { couponId: "code-1", userId: "user-1", count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    });
    // The allowance took the use again. What is asserted is that the increment
    // landed on this buyer's row, not the whole where: the take-back now carries a
    // ceiling, and pinning the object here would go red on any future guard while
    // the increment still landed. The ceiling itself is pinned by its own case.
    const tookBack = tx.coupon_user_usage.updateMany.mock.calls.filter(
      (call: any[]) => call[0]?.data?.count?.increment === 1,
    );
    expect(tookBack).toHaveLength(1);
    expect(tookBack[0][0].where).toMatchObject({ couponId: "code-1", userId: "user-1" });
  });

  it("leaves the counter alone but still re-takes the redemption when the code is at its last use", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    tx.coupon_redemptions.findMany.mockResolvedValue([{ couponId: "code-1", createdAt: new Date("2026-01-01") }]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.findUnique.mockResolvedValue({ usedCount: 10, maxUses: 10 });

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    // the order goes back, and the code is not pushed over its own limit
    expect(res.status).toHaveBeenCalledWith(502);
    expect(tx.discount_codes.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { usedCount: { increment: 1 } } }),
    );
    // The redemption row goes back anyway: the restored order is discounted,
    // so the buyer's allowance has to show it, or the same code can be spent
    // again on that very order.
    expect(tx.coupon_redemptions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        couponId: "code-1",
        userId: "user-1",
        orderId: oid,
      }),
    });
    // The drift is on the record with the code, the order and the path taken.
    expect((globalThis as any).__logger.error).toHaveBeenCalledWith(
      expect.stringContaining("usedCount is one low for this code"),
    );
    expect((globalThis as any).__logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Path: coupon at its limit"),
    );
  });

  it("records the drift when a use lands while the undo is taking its use back", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    tx.coupon_redemptions.findMany.mockResolvedValue([{ couponId: "code-1", createdAt: new Date("2026-01-01") }]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.findUnique.mockResolvedValue({ usedCount: 4, maxUses: 10 });
    // The cancel's decrement lands; the undo's compare-and-set loses to a use
    // another order took in between.
    tx.discount_codes.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    expect(res.status).toHaveBeenCalledWith(502);
    // The row goes back even though the counter did not: this order's use is
    // counted for the buyer, and only usedCount is left one low.
    expect(tx.coupon_redemptions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        couponId: "code-1",
        userId: "user-1",
        orderId: oid,
      }),
    });
    expect((globalThis as any).__logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("SAVE10"),
    );
    expect((globalThis as any).__logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("usedCount is one low for this code"),
    );
    expect((globalThis as any).__logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("Path: another use landed first"),
    );
  });

  it("re-takes the redemption when the coupon row is gone", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    tx.coupon_redemptions.findMany.mockResolvedValue([{ couponId: "code-1", createdAt: new Date("2026-01-01") }]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.findUnique.mockResolvedValue(null);

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    expect(res.status).toHaveBeenCalledWith(502);
    // There is no counter to reconcile, but the row still records that this
    // order used the code.
    expect(tx.coupon_redemptions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        couponId: "code-1",
        userId: "user-1",
        orderId: oid,
      }),
    });
    expect((globalThis as any).__logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("Path: coupon row gone"),
    );
  });

  it("creates one redemption row, not two, when the undo succeeds cleanly", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    tx.coupon_redemptions.findMany.mockResolvedValue([{ couponId: "code-1", createdAt: new Date("2026-01-01") }]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.findUnique.mockResolvedValue({ usedCount: 4, maxUses: 10 });

    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    expect(tx.coupon_redemptions.create).toHaveBeenCalledTimes(1);
    expect((globalThis as any).__logger.warning).not.toHaveBeenCalledWith(
      expect.stringContaining("usedCount is one low"),
    );
  });

  it("does not claim the order was put back when the commit itself fails", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    // The callback runs to the end and then the commit fails: the outcome must
    // not have been recorded as reverted before the transaction returned.
    // The claim commits; the undo's commit is the one that fails.
    db.$transaction
      .mockImplementationOnce(async (fn: any) => fn(tx))
      .mockImplementationOnce(async (fn: any) => {
        await fn(tx);
        throw new Error("WriteConflict: commit failed");
      });

    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json.mock.calls[0][0].message).toMatch(/stays cancelled/i);
    expect(res.json.mock.calls[0][0].message).not.toMatch(/was not cancelled/i);
  });

  it("alerts an admin when the undo is blocked, instead of waiting on the retry clock", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    // The claim commits; the undo's commit is the one that fails.
    db.$transaction
      .mockImplementationOnce(async (fn: any) => fn(tx))
      .mockImplementationOnce(async (fn: any) => {
        await fn(tx);
        throw new Error("WriteConflict: commit failed");
      });

    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });

    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: expect.stringMatching(/manual settling/i),
        message: expect.stringContaining("ORD-1042"),
      }),
    });
  });

  it("keeps the cancellation when the provider already has the refund despite a lost response", async () => {
    processRefund.mockRejectedValue(new Error("timeout after refund"));
    refundAlreadyIssued.mockResolvedValue("issued");
    refundStateAtProvider.mockResolvedValue("succeeded");
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
    expect(res.status).toHaveBeenCalledWith(200);
    // claimed once, never undone
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("refunded");
  });

  it("keeps a refund the provider has not paid out yet pending, and does not call it refunded", async () => {
    // A refund that is live at the provider can still fail: pending or
    // requires_action is not money the buyer has back. Recording it as refunded
    // closed the order with nothing watching the refund.
    processRefund.mockRejectedValue(new Error("timeout after refund"));
    refundAlreadyIssued.mockResolvedValue("issued");
    refundStateAtProvider.mockResolvedValue("inflight");
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    // The order really is cancelled and the stock is back; only the refund is
    // not confirmed, and the buyer is told that.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        refund: expect.objectContaining({ refunded: false, pending: true }),
      }),
    );
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
    const buyer = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "user-1");
    // The exact sentence, and neither of the two claims the old one made. The
    // sentence is the same one the page prints, so the cancel path and the order
    // page cannot drift into two accounts of the same unconfirmed refund.
    expect(buyer.message).toContain(
      "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    );
    expect(buyer.message).not.toContain("payment provider");
    expect(buyer.message).not.toContain("within a day");
  });

  it("says the provider holds the refund only when it actually does", async () => {
    // The lost-response path reports what it found. "The provider has this refund
    // and has not paid it out yet" is true for inflight and wrong for the other
    // two: one means the provider has no refund at all, the other that it could
    // not be read.
    const messageFor = async (state: string) => {
      jest.clearAllMocks();
      db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
      tx.orders.updateMany.mockResolvedValue({ count: 1 });
      tx.discount_codes.updateMany.mockResolvedValue({ count: 1 });
      processRefund.mockRejectedValue(new Error("timeout"));
      refundAlreadyIssued.mockResolvedValue("issued");
      refundStateAtProvider.mockResolvedValue(state);
      const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });
      return res.json.mock.calls[0][0].refund.message as string;
    };

    expect(await messageFor("inflight")).toContain("has this refund and has not paid it out yet");
    expect(await messageFor("none")).toContain("reported no refund for this order");
    expect(await messageFor("unknown")).toContain("state could not be read");
    for (const state of ["none", "unknown"]) {
      expect(await messageFor(state)).not.toContain("has this refund");
    }
  });

  it("keeps the cancellation with a pending refund when the refund state cannot be confirmed, and tells both sides", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("unattributable");
    const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
    // The order really is cancelled, so the buyer is not told the cancel failed.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, refund: { refunded: false, pending: true } }),
    );
    // claimed once, never undone: nobody can say the money did not move
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    // The seller's stock and payout changed even though the refund did not clear,
    // and the buyer is not left with "will be settled shortly" and silence.
    const receivers = db.notifications.create.mock.calls.map((c: any[]) => c[0].data.receiverId);
    expect(receivers).toEqual(["seller-1", "user-1"]);
    expect(db.notifications.create.mock.calls[0][0].data.message).toContain("stock is back");
  });

  it("tells the seller the refund was not recorded when the order write fails", async () => {
    // The provider took the refund but the order's copy of it could not be
    // written. "The payment was refunded." is then a claim about a record that
    // does not carry it, and the dispute path already refuses to make it for the
    // same condition - so one order reads the same way whichever path cancelled
    // it.
    processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
    db.orders.updateMany.mockRejectedValueOnce(new Error("mongo down"));
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });
    const seller = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "seller-1");
    expect(seller.message).toContain("has not been recorded on the order yet");
    expect(seller.message).not.toContain("The payment was refunded.");
    // The buyer is the stronger case: one sentence, no order page to check it
    // against, and money they are waiting for that nothing is tracking.
    const buyer = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "user-1");
    expect(buyer.message).toContain("has not been recorded on the order yet");
    expect(buyer.message).not.toContain("The payment was refunded");
    expect(buyer.title).toBe("Your refund has not been recorded yet");
  });

  it("does not promise a confirmation for a pending refund the order did not record", async () => {
    // The sweep that sends the confirmation selects orders on refundStatus
    // "pending", and the write that failed is the one that would have set it. So
    // the buyer must not be told to wait for a confirmation nothing will send.
    processRefund.mockResolvedValue({ refunded: false, pending: true, message: "processing" });
    db.orders.updateMany.mockRejectedValueOnce(new Error("mongo down"));
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });
    const buyer = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "user-1");
    expect(buyer.title).toBe("Your refund was accepted");
    expect(buyer.message).toContain("has been accepted by the payment provider");
    expect(buyer.message).not.toContain("we will tell you as soon as it is confirmed");
  });

  it("does not send the seller to record a refund on an order where nothing was paid", async () => {
    // Cash on delivery, nothing taken: the failed write has no refund to record,
    // so the seller is not given a task that does not exist.
    db.orders.updateMany.mockRejectedValueOnce(new Error("mongo down"));
    await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });
    const seller = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "seller-1");
    expect(seller.message).toContain("Nothing was paid online.");
    expect(seller.message).not.toContain("has not been recorded on the order yet");
  });

  it("does not talk about a refund to a cash on delivery buyer", async () => {
    // Nothing was paid online, so "we could not confirm your refund" would be
    // nonsense to this buyer.
    const { res } = await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });
    expect(res.status).toHaveBeenCalledWith(200);
    const buyer = db.notifications.create.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.receiverId === "user-1");
    expect(buyer.title).toBe("Your order was cancelled");
    expect(buyer.message).not.toMatch(/could not confirm|being sorted|on its way/i);
    expect(buyer.message).toContain("nothing to pay on delivery");
    const seller = db.notifications.create.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.receiverId === "seller-1");
    expect(seller.message).toContain("Nothing was paid online.");
  });

  it("tells the admin when a card refund lands in manual, so it is not invisible", async () => {
    // Nothing to refund at the provider (no intent on record): the order is
    // cancelled with refundStatus "manual", which the reconcile job never scans.
    processRefund.mockResolvedValue({ refunded: false, message: "No paymentIntentId on record." });
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
    const admin = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "admin-1");
    expect(admin.title).toBe("Cancelled order refund needs manual settling");
    expect(admin.message).toContain("Credit Card");
  });

  it("answers 409 when someone else already changed the order", async () => {
    tx.orders.updateMany.mockResolvedValue({ count: 0 });
    const { res } = await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx.products.updateMany).not.toHaveBeenCalled();
  });

  it("tells the buyer a card refund that did not go through needs the team", async () => {
    processRefund.mockResolvedValue({ refunded: false, message: "the provider refused the refund" });
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    const buyer = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "user-1");
    // What the buyer is told, in full: the refund needs the team, and nobody
    // claims to be on it. The settle route writes no buyer notification, so a
    // promise that they would hear when it is done would be false.
    expect(buyer.title).toBe("We still owe you this refund");
    expect(buyer.message).toBe(
      `Order ORD-1042 was cancelled. You will still be refunded; our team has been told and will review it. Once it is sent, it can take 5 to 10 business days to appear on your statement, depending on your bank.`,
    );
    expect(buyer.message).not.toMatch(/person is settling|on it now|you will be told/i);
    // No promise of automatic checking: the reconcile job only scans "pending",
    // so a "manual" order is never looked at again.
    expect(buyer.message).not.toMatch(/keep checking|will tell you when it clears/i);
    // The toast says the same sentence as the notification, word for word: both name the
    // order by the number the buyer's order page shows, and neither falls back to the
    // six-character fragment.
    expect(res.json.mock.calls[0][0].message).toBe(buyer.message);
  });

  it("says only what it can keep, on every refund state the buyer can be left in", async () => {
    // The controller had its own copy of these three states and it drifted from
    // the job's: it promised the buyer a notification nobody sends, said a person
    // was already on a manual refund, and told a buyer the stock was back. This
    // walks all four states through the buyer's own route and pins the exact
    // sentence, so a change here is visible as a failure rather than as a phrase
    // quietly disappearing.
    const oidText = `Order ORD-1042 was cancelled.`;
    const expected = {
      // Read from the module that owns the words rather than retyped: the sentence is one
      // string in the product, and a spec that writes it out again is a second copy of it.
      refunded: `${oidText} ${refundedSettledSentence()}`,
      pending: `${oidText} We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.`,
      manual: `${oidText} You will still be refunded; our team has been told and will review it. Once it is sent, it can take 5 to 10 business days to appear on your statement, depending on your bank.`,
      none: `${oidText} Nothing was paid online, so there is nothing to refund and nothing to pay on delivery.`,
    } as const;

    const runState = async (state: keyof typeof expected) => {
      jest.clearAllMocks();
      db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
      tx.orders.updateMany.mockResolvedValue({ count: 1 });
      tx.discount_codes.updateMany.mockResolvedValue({ count: 1 });
      refundAlreadyIssued.mockResolvedValue("not-issued");
      if (state === "refunded") {
        processRefund.mockResolvedValue({ refunded: true, message: "ok" });
        return run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });
      }
      if (state === "pending") {
        processRefund.mockRejectedValue(new Error("timeout"));
        refundAlreadyIssued.mockResolvedValue("unattributable");
        return run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });
      }
      if (state === "manual") {
        processRefund.mockResolvedValue({ refunded: false, message: "the provider refused the refund" });
        return run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });
      }
      return run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });
    };

    for (const state of Object.keys(expected) as (keyof typeof expected)[]) {
      const { res } = await runState(state);
      const buyer = db.notifications.create.mock.calls
        .map((c: any[]) => c[0].data)
        .find((d: any) => d.receiverId === "user-1");
      // What the buyer is told, and the same sentence in the toast.
      expect(buyer.message).toBe(expected[state]);
      expect(res.json.mock.calls[0][0].message).toBe(expected[state]);
      // And nothing it cannot keep.
      expect(buyer.message).not.toMatch(
        /on its way|person is settling|on it now|you will be told|a few days|day or two|stock is back/i,
      );
    }
  });

  it("does not tell a card buyer nothing was paid when the refund needs a person", async () => {
    processRefund.mockResolvedValue({ refunded: false, message: "No paymentIntentId on record." });
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: null,
    });
    const buyer = db.notifications.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.receiverId === "user-1");
    expect(buyer.message).not.toContain("Nothing was paid online");
    expect(res.json.mock.calls[0][0].message).not.toContain("Nothing was paid online");
  });

  it("records no refund status for a cash on delivery order", async () => {
    const { res } = await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });
    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { refundStatus: null } }),
    );
    expect(res.json.mock.calls[0][0].message).toContain("Nothing was paid online");
  });

  it("says the payment was refunded in the toast when the refund went through", async () => {
    processRefund.mockResolvedValue({ refunded: true, message: "ok" });
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    expect(res.json.mock.calls[0][0].message).toBe(
      `Order ORD-1042 was cancelled. ${refundedSettledSentence()}`,
    );
  });

  it("does not write a second redemption row when the undo runs twice", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    tx.coupon_redemptions.findMany.mockResolvedValue([{ couponId: "code-1", createdAt: new Date("2026-01-01") }]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.findUnique.mockResolvedValue({ usedCount: 4, maxUses: 10 });
    // The row an earlier undo already wrote. coupon_redemptions has no unique
    // key on (orderId, userId), so the database would take a second one and the
    // per-user limit would read two uses for one code.
    tx.coupon_redemptions.findFirst.mockResolvedValue({ id: "redemption-1" });

    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    expect(tx.coupon_redemptions.create).not.toHaveBeenCalled();
    const increments = tx.discount_codes.updateMany.mock.calls.filter(
      (c: any) => c[0]?.data?.usedCount?.increment,
    );
    expect(increments).toHaveLength(0);
    const retakes = tx.coupon_user_usage.updateMany.mock.calls.filter(
      (c: any) => c[0]?.data?.count?.increment,
    );
    expect(retakes).toHaveLength(0);
    expect((globalThis as any).__logger.warning).toHaveBeenCalledWith(
      expect.stringMatching(/already there, so no second row was written/),
    );
  });

  it("floors the counter at zero instead of skipping when the order holds more rows than it counted", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    tx.coupon_redemptions.findMany.mockResolvedValue([
      { couponId: "code-1", createdAt: new Date("2026-01-01") },
      { couponId: "code-1", createdAt: new Date("2026-01-01") },
    ]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 2 });
    tx.discount_codes.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    // One row, one use, one floor: the first row's decrement misses, so its
    // floor runs, and the second row's decrement then takes the counter down.
    const giveBack = tx.discount_codes.updateMany.mock.calls[0][0];
    expect(giveBack.where).toEqual({ id: "code-1", usedCount: { gte: 1 } });
    expect(giveBack.data).toEqual({ usedCount: { decrement: 1 } });
    const floor = tx.discount_codes.updateMany.mock.calls[1][0];
    expect(floor.where).toEqual({ id: "code-1", usedCount: { lt: 1 } });
    expect(floor.data).toEqual({ usedCount: 0 });
    expect(tx.coupon_redemptions.deleteMany).toHaveBeenCalled();
    expect(tx.coupon_user_usage.updateMany).toHaveBeenCalled();
  });

  it("says so when the floor itself matches nothing", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    tx.coupon_redemptions.findMany.mockResolvedValue([{ couponId: "code-1", createdAt: new Date("2026-01-01") }]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.updateMany.mockResolvedValue({ count: 0 });

    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", couponCode: "SAVE10" });

    expect((globalThis as any).__logger.warning).toHaveBeenCalledWith(
      expect.stringMatching(/matched nothing to floor/),
    );
  });
});

// The provider's own webhook lands while the refund call is in flight, so the record
// this route writes is priced from a row that has moved since it read it (row 1597).
describe("the refund record is priced from the row at the write", () => {

/**
 * Whether a row answers a where document, the way the database would.
 *
 * Written out rather than approximated: the write below is an updateMany whose only
 * defence is its where, so the fake has to be able to say "no" for the same reason the
 * database would. A condition this does not know throws instead of being ignored - an
 * ignored arm is a guard that silently stops guarding while the test stays green.
 */
const matches = (where: any, row: Record<string, any>): boolean => {
  if (where === undefined || where === null) return true;
  if (typeof where !== "object") throw new Error(`not a where document: ${JSON.stringify(where)}`);
  const present = (field: string) =>
    Object.prototype.hasOwnProperty.call(row, field) && row[field] !== null && row[field] !== undefined;
  const fieldMatches = (field: string, condition: any): boolean => {
    if (condition === null) return !present(field);
    if (typeof condition !== "object") return row[field] === condition;
    for (const [op, value] of Object.entries(condition)) {
      const actual = row[field];
      switch (op) {
        case "isSet":
          if ((value === true) !== present(field)) return false;
          break;
        case "not":
          // `not: null` means "has a value"; `not: x` means "is not x".
          if (value === null) {
            if (!present(field)) return false;
          } else if (actual === value) return false;
          break;
        case "in":
          if (!(value as any[]).includes(actual)) return false;
          break;
        case "lt":
          if (!(actual < (value as number))) return false;
          break;
        case "lte":
          if (!(actual <= (value as number))) return false;
          break;
        case "gt":
          if (!(actual > (value as number))) return false;
          break;
        case "gte":
          if (!(actual >= (value as number))) return false;
          break;
        case "equals":
          if (actual !== value) return false;
          break;
        default:
          throw new Error(`the fake does not know the condition ${op} on ${field}`);
      }
    }
    return true;
  };
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (condition as any[]).every((part) => matches(part, row));
    if (key === "OR") return (condition as any[]).some((part) => matches(part, row));
    if (key === "NOT") return !matches(condition, row);
    return fieldMatches(key, condition);
  });
};

  // findUnique answers with a snapshot, because the route holds the object it read.
  const holdRow = (initial: Record<string, any>) => {
    const row: Record<string, any> = { ...initial };
    db.orders.findUnique.mockImplementation(async () => ({ ...row }));
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, row)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    db.orders.update.mockImplementation(async ({ data }: any) => {
      Object.assign(row, data);
      return { ...row };
    });
    return row;
  };

  const cancel = async () => {
    const res = makeRes();
    const next = jest.fn();
    await cancelOrder({ params: { orderId: oid }, user: { id: "user-1" } } as any, res, next);
    return { res, next };
  };

  it("does not price the cap from a figure the webhook has already raised", async () => {
    const row = holdRow({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      refundedMinor: 0,
      refundSettledMinor: 0,
    });
    // The provider answers "no refund" after its own webhook has recorded 40.00 of
    // this refund as settled on the same row.
    processRefund.mockImplementation(async () => {
      row.refundedMinor = 4_000;
      row.refundSettledMinor = 4_000;
      return { refunded: false, message: "no payment intent" };
    });

    const { res } = await cancel();

    expect(res.status).toHaveBeenCalledWith(200);
    // 100.00 committed, 40.00 already back: 60.00 is what a person still sends.
    expect(row.refundOwedMinor).toBe(6_000);
    expect(row.refundSettledBaseMinor).toBe(4_000);
  });

  // The refusal answers, driven through the fake that evaluates the where: a fake
  // that cannot say no is how a guard that binds nothing stays green.
  const logged = () => (globalThis as any).__logger as { error: jest.Mock };

  it("refuses the record when the row already carries a refund somebody else decided", async () => {
    const row = holdRow({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      refundedMinor: 0,
      refundSettledMinor: 0,
    });
    processRefund.mockImplementation(async () => {
      // A case records the amount it is about to pay while the refund call is in
      // flight, so the re-read finds this money already decided.
      row.refundStatus = "manual_pending";
      row.refundedMinor = 10_000;
      row.refundSettledMinor = 10_000;
      return { refunded: false, message: "no payment intent" };
    });

    const { res } = await cancel();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(row.refundStatus).toBe("manual_pending");
    // Nothing of the record was written: the amount owed the provider's answer would
    // have priced is not on the row.
    expect(row.refundOwedMinor).toBeUndefined();
    expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/records a settled refund/));
  });

  it("refuses the record when the row moves between the re-read and the write, and does not say it was recorded", async () => {
    const row = holdRow({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      refundedMinor: 0,
      refundSettledMinor: 0,
    });
    processRefund.mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." });
    // The provider's webhook settles a partial refund in the microseconds between the
    // re-read and the write: the figures this record was priced from are no longer the
    // row's, so the compare-and-set has to miss.
    db.orders.findUnique.mockImplementation(async (args: any) => {
      const snapshot = { ...row };
      if (args?.select?.refundSettledMinor) {
        row.refundedMinor = 9_000;
        row.refundSettledMinor = 9_000;
      }
      return snapshot;
    });

    const { res } = await cancel();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(row.refundOwedMinor).toBeUndefined();
    expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/the row moved under the write/));
    // And the buyer is told the record is missing, not that the refund was issued.
    const buyer = db.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.receiverId === "user-1");
    expect(buyer.message).toContain("has not been recorded on the order yet");
    expect(buyer.message).not.toContain("The payment was refunded");
  });

  it("binds the absence of a status, so a status-only writer cannot slip under the pin", async () => {
    // No refundStatus on the row at all: the state every order is in until a refund is
    // queued on it, and the one the where used to leave unbound.
    const row = holdRow({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    processRefund.mockResolvedValue({ refunded: false, message: "no payment intent" });
    db.orders.findUnique.mockImplementation(async (args: any) => {
      const snapshot = { ...row };
      if (args?.select?.refundSettledMinor) row.refundStatus = "manual";
      return snapshot;
    });

    await cancel();

    // The status-only writer's answer is the row's, and this record did not land on
    // top of it: the amount owed is not on the row.
    expect(row.refundStatus).toBe("manual");
    expect(row.refundOwedMinor).toBeUndefined();
    expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/the row moved under the write/));
  });
});
