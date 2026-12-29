// Cancelling an order: paid and pending cash on delivery orders, stock given back, refund failures.
import { refundedSettledSentence } from "../../packages/utils/refund-copy";
import { deriveOrderState } from "@packages/utils/order-state";
import { refundOwedReading, refundStillOwedMinor } from "@packages/utils/order-status";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));

const tx = {
// A row carrying the version the write lands on. An empty `{ value: {} }` is a row with no
// version - the state the write exists to remove - and the writer now refuses it.
  $runCommandRaw: async () => ({ value: { stateVersion: 1 } }),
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
    $transaction: jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
    orders: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn().mockResolvedValue({}) },
    order_items: { findMany: jest.fn() },
    shops: { findUnique: jest.fn().mockResolvedValue({ sellerId: "seller-1", name: "shop" }) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
    // The cancel route now reads the order's log (order-cancel-refund-on-record.ts). These fixtures
    // carry no events, so an empty log is the answer a real empty log gives.
  // A row carrying the version the write lands on. An empty `{ value: {} }` is a row with no
// version - the state the write exists to remove - and the writer now refuses it.
  $runCommandRaw: async () => ({ value: { stateVersion: 1 } }),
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

import { unset } from "@packages/libs/mongo/unset";
import { REFUND_QUEUE_STATUSES } from "../../apps/order-service/src/utils/refund-queue-statuses";
import prisma from "@packages/libs/prisma";

import { cancelOrder } from "../../apps/order-service/src/controllers/order";
import {
  CHARGEBACK_LOSS_NO_REFUND_NOTE,
  chargebackLossAbsentWhere,
  chargebackLossRecordedWhere,
} from "@packages/utils/reconciliation-chargeback";
import { refundStateAllowsCancelWhere } from "@packages/utils/cancel-refusal";
import { UNVERIFIED_REFUND_NOTE } from "../../apps/order-service/src/utils/order-refund-record";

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

describe("the figure the cancel asks the provider for", () => {
  it("sends what the row still owes, in the send's options and not on the order", async () => {
    // The row that over-refunded: the order is fully committed (refundedMinor is the whole total,
    // which is what keeps the cancel from being refused) and part of that money has already gone
    // back, so the request may only ask for the 50.00 still owed. The call handed `amountMinor` to
    // the order object through an untyped require, so the send read its options as empty and priced
    // the request from `total` - 300.00 - which the provider was asked for and the buyer received.
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_cancel_partial",
      total: 300,
      refundedMinor: 30_000,
      refundSettledMinor: 25_000,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    // Two arguments, which is the shape the real send reads: the order, then its options.
    expect(processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ id: oid, total: 300 }),
      expect.objectContaining({ amountMinor: 5000 }),
    );
  });
});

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
    // The cancellation's own claim. Not a count on the handle: the refund record's write
    // rides the same transaction now that it shares the log append's, so the handle carries
    // two writes on a paid order.
    expect(tx.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "Cancelled" }) }),
    );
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
    // The claim, then the refund. The settled arm's raise writes the row again after the refund
    // answers, so the sequence is pinned where the ordering matters rather than in full.
    expect(calls.slice(0, 2)).toEqual(["claim", "refund"]);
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
        // The refund-state arm, which now also admits a `failed` attempt (row 1462) - a state
        // that moved no money, so the cancellation may claim over it and queue the refund.
        refundStateAllowsCancelWhere(),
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

  // The record write, told from the claim beside it: the claim sets `status: "Cancelled"` and the
  // record writes the refund fields, and both go through the same transaction double.
  const recordWriteOf = () =>
    tx.orders.updateMany.mock.calls
      .map((call: any) => call[0])
      .find((args: any) => args?.data && "refundStatus" in args.data && !("status" in args.data));

  it("writes no figure on a row committed past its total, and still queues the record", async () => {
    // A case recorded what the provider actually paid, so the column sits above the order's total:
    // 350.00 committed on a 300.00 order. There is nothing left to commit, and writing the total
    // here would cut the column down to it - the seller's net revenue then reading higher than the
    // money that went back. The rest of the record still has to land, or the row stays in the queue.
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_over_committed",
      total: 300,
      refundedMinor: 35_000,
      refundSettledMinor: 25_000,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    const record = recordWriteOf();
    expect(record).toBeDefined();
    expect(record.data).not.toHaveProperty("refundedMinor");
    expect(record.data.refundStatus).toEqual(expect.any(String));
    expect(record.data.refundOwedMinor).toBe(0);
    expect(record.data.refundSettledBaseMinor).toBe(25_000);
  });

  it("still writes the total on a row that has not been committed past it", async () => {
    // The control, and the reason the omission above is a condition rather than a deletion: on a
    // row with 100.00 of a 300.00 order committed, this record is what commits the rest.
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_part_committed",
      total: 300,
      refundedMinor: 10_000,
      refundSettledMinor: 0,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    const record = recordWriteOf();
    expect(record).toBeDefined();
    expect(record.data.refundedMinor).toBe(30_000);
    expect(record.data.refundOwedMinor).toBe(20_000);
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
      "No refund is owed: this payment was already returned to the buyer when the chargeback was lost.",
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

  it("names the log write when the undo's own event could not be appended", async () => {
    // The append is the first write in the undo's transaction, so its failure is what rolls the undo
    // back - and the catch reports the undo. That sentence is true and says nothing about the order's
    // log being short, so the failure is named where it happened. Without that, an operator reading
    // "the undo was blocked" cannot tell a log write that failed from a row that moved.
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const creating = tx.order_events.create.getMockImplementation();
    tx.order_events.create.mockImplementation(async (args: any) => {
      const kind = args?.data?.kind ?? args?.kind;
      if (kind === "cancellation_reverted") throw new Error("the log is down");
      return creating ? creating(args) : (args?.data ?? {});
    });
    try {
      const { res } = await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card" });
      const said = (globalThis as any).__logger.error.mock.calls.map((call: any[]) => String(call[0])).join("\n");
      // The fact, the cause, and the enclosing operation it belongs to - all three, because the
      // third is what a reader needs to find the rest of the story.
      expect(said).toContain("the cancellation_reverted event could not be appended");
      expect(said).toContain("the log is down");
      expect(said).toContain("Could not undo the cancellation");
      // And the undo did not happen: the transaction rolled back, so the order is still Cancelled
      // with its refund pending rather than reading Paid with no refund owed.
      const first = res.status.mock.calls[0][0];
      expect(first).toBeGreaterThanOrEqual(500);
    } finally {
      tx.order_events.create.mockImplementation(creating);
    }
  });

  it("takes back the cap, the base and the note it queued when the provider says no refund was issued", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    const { res } = await run(order);
    expect(res.status).toHaveBeenCalledWith(502);

    // claim, then the undo
    const [claim, undo] = tx.orders.updateMany.mock.calls.map((c: any) => c[0]);
    expect(claim.data).toMatchObject({
      refundStatus: "pending",
      refundOwedMinor: 10000,
      refundSettledBaseMinor: 0,
    });

    // The row this request wrote, with the undo's own data applied to it - built from the two
    // writes rather than by hand, so a field the undo forgets to clear is a field the readers
    // below still see.
    const afterUndo = { ...order, ...claim.data, ...undo.data };
    expect(undo.data).toMatchObject({
      status: "Paid",
      refundStatus: null,
      refundOwedMinor: null,
      refundSettledBaseMinor: null,
      refundNote: null,
    });

    // What a screen asks. Without the release the row reads Paid with a null status and
    // refundStillOwedMinor answers the whole order - a refund waiting to be sent that nobody owes.
    expect(refundStillOwedMinor(afterUndo)).toBe(0);
    expect(refundOwedReading(afterUndo)).toEqual({ kind: "none" });

    // The release is pinned to the two figures this request queued, so it cannot take back a cap
    // a case decision or a settlement wrote between the claim and this undo.
    expect(undo.where.AND).toEqual([{ refundOwedMinor: 10000 }, { refundSettledBaseMinor: 0 }]);
  });

  it("refuses the cancellation when the total overflows, instead of handing the send a figure it must refuse", async () => {
    // The door used to leave this to the send: an overflowed total is above zero, so it passed the
    // door's own test, reached processRefund with an unpriceable amountMinor, and came back as
    // `refusedAmount: "unreadable"` - a result the door could not tell from a provider that
    // answered, so the cancellation was recorded as a refund that needs a person on a total nobody
    // can price. The door now asks the same question the send asks - one predicate, `isSendableRefundMinor`,
    // read by both - before the claim.
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_overflow",
      total: 2e306,
    };

    const { res } = await run(order);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toMatch(/total on this order does not price a refund/i);
    // The sentence names the shape that reaches it. The total read perfectly well at 2e306; what it
    // cannot do is price, and an operator told it "could not be read" goes looking for a missing
    // total on a row whose total is absurd.
    expect(res.json.mock.calls[0][0].message).toMatch(/overflows when it is converted to piastres/i);
    // Nothing was claimed, nothing was sent, and nothing was undone: the order is left exactly as
    // it was.
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(processRefund).not.toHaveBeenCalled();
  });

  it("queues no cap when the order's total overflows in piastres", async () => {
    // Reachable, not hypothetical: a price at the piastre-finite boundary times a quantity of two
    // is a total whose hundredfold is Infinity, and `Math.max(0, Infinity - x)` is Infinity - a cap
    // nothing can show, nothing can send and no pin can match. The row keeps no cap, so a person
    // prices it from the payment record.
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 2e306,
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    await run(order);

    const claim = tx.orders.updateMany.mock.calls[0][0];
    expect(claim.data.refundOwedMinor).toBeUndefined();
    expect(claim.data.refundSettledBaseMinor).toBeUndefined();
    // The note still says a person has to settle it: the refund is owed, only its figure is not
    // one this row can price.
    expect(claim.data.refundStatus).toBe("pending");
    expect(claim.data.refundNote).toEqual(expect.any(String));
  });

  it("queues and then releases the room the order has left, not its whole total", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    // Every figure here is a different number, so the assertions can tell them apart: the order is
    // 100.00 and 50.00 of it is already committed, so the room this cancellation may queue is
    // 50.00. The earlier case in this file carries refundedMinor 0, where the total and the room
    // are the same number and a cap that forgot the committed figure reads as a right one.
    //
    // The base is 0 on this row because nothing has settled on it, not because a settled row
    // cannot reach this claim: the door refuses one only when nothing is left to send or when a
    // remainder is left above zero (cancel-refusal.ts:107-108), and the case below carries a row
    // that settles money and still reaches the claim. The subtraction of the committed figure is
    // what this case holds.
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 5000,
      refundSettledMinor: 0,
    };

    await run(order);

    const [claim, undo] = tx.orders.updateMany.mock.calls.map((c: any) => c[0]);
    // The room the order has left, not its total.
    expect(claim.data).toMatchObject({ refundOwedMinor: 5000, refundSettledBaseMinor: 0 });

    // And the undo pins those two figures, so the release can only take back the cap this request
    // queued. A cap priced at the whole total would pin 10000 here and never match the row it wrote.
    expect(undo.where.AND).toEqual([{ refundOwedMinor: 5000 }, { refundSettledBaseMinor: 0 }]);
    expect(undo.data).toMatchObject({ refundOwedMinor: null, refundSettledBaseMinor: null });
  });

  it("pins the base the row actually carries when the committed figure already covers the total", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    // The row the door allows because nothing is left to commit: 300.00 is committed, 200.00 of it
    // has settled, so this cancellation queues a cap of 0 while 100.00 is still owed to the buyer -
    // the row cancel-refusal.ts:114-119 describes in its own words. The base is the marker the cap
    // is measured from, and here it is 200.00: a release pinned to a constant zero would never
    // match the row the claim wrote, and the cap would stay on a Paid order.
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 20000,
    };

    await run(order);

    const [claim, undo] = tx.orders.updateMany.mock.calls.map((c: any) => c[0]);
    expect(claim.data).toMatchObject({ refundOwedMinor: 0, refundSettledBaseMinor: 20000 });
    expect(undo.where.AND).toEqual([{ refundOwedMinor: 0 }, { refundSettledBaseMinor: 20000 }]);
    expect(undo.data).toMatchObject({ refundOwedMinor: null, refundSettledBaseMinor: null });

    // The disagreement this row records rather than fixes. The claim queues a cap of 0 - the total
    // less what is committed, which is all that is left to commit - while the request asks the
    // provider for the 100.00 still outstanding, the total less what settled. Both are right for
    // their own question and on this row they are different numbers. That divergence is filed as its
    // own row; a case that builds this row and says nothing about it leaves it in a comment.
    expect(processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ id: oid }),
      expect.objectContaining({ amountMinor: 10000 }),
    );
  });

  it("parks the money a reverted cancellation leaves owed, instead of leaving it with no status", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    // The row the door allows because nothing is left to commit: 300.00 committed, 200.00 settled,
    // so the cancellation queues a cap of 0 and asks the provider for the 100.00 still owed. The
    // provider refuses, the undo puts the row back - and before this write the 100.00 came back to
    // a Paid order with no refund status, which every reader prices at zero.
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 20000,
    };

    const { res } = await run(order);

    expect(res.status).toHaveBeenCalledWith(502);
    const parked = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((write: any) => write?.data?.refundOwedMinor === 10000);
    expect(parked).toBeDefined();
    // Pinned to the row the undo restored: the figures it was priced from, the status it wrote, and
    // no cap, so a row that moved in between is not overwritten.
    expect(parked.where).toMatchObject({
      id: oid,
      status: "Paid",
      refundedMinor: 30000,
      refundSettledMinor: 20000,
    });
    // Both optional columns go through `unset`: a bare null matches nothing on Mongo for a row
    // where the field was never written, and this pin has to land on the row the undo restored.
    expect(parked.where.AND).toEqual([unset("refundStatus"), unset("refundOwedMinor")]);
    expect(parked.data).toMatchObject({
      refundStatus: "manual",
      refundOwedMinor: 10000,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 20000,
    });
    // And the write is what makes the row readable: the shared reader prices it, which is the
    // difference between a debt a person can see and one nothing reports.
    expect(refundStillOwedMinor({ ...order, ...parked.data })).toBe(10000);
  });

  it("parks it where a person will find it, not where a sweep would", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 20000,
    };

    await run(order);

    const parked = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((write: any) => write?.data?.refundOwedMinor === 10000);
    expect(parked).toBeDefined();

    // Reachable is a different claim from "the write happened" and "the figure prices", and it
    // is the one the reviewer asked for: the refund queue's order-side arm lists
    // REFUND_QUEUE_STATUSES, so this status has to be in that list or no screen shows the debt.
    expect(REFUND_QUEUE_STATUSES).toContain(parked.data.refundStatus);
    // And it must not be a state a sweep will send from. The reconcile job selects Cancelled
    // rows with pending or unverified (order-lifecycle.job.ts:1149-1152), and this row goes
    // back to its pre-cancel status, so nothing unattended can move this money.
    expect(["pending", "unverified"]).not.toContain(parked.data.refundStatus);
    expect(order.status).not.toBe("Cancelled");
  });

  it("parks nothing on a reverted cancellation that leaves nothing owed", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    await run(order);

    const caps = db.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .filter((write: any) => write?.data && "refundOwedMinor" in write.data);
    expect(caps).toHaveLength(0);
  });

  it("records the provider's refusal on the reverted event, so support has the reason", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    await run(order);

    // The order goes back to exactly what it was - no refund record, no money field to carry the
    // answer - so the event is the only place the reason can live. Measured on the running stack
    // before this: a permanent provider refusal produced cancelled then cancellation_reverted and
    // named the provider in neither, so the buyer was told to contact support about a silence.
    const events = tx.order_events.create.mock.calls.map((c: any) => c[0]?.data ?? c[0]);
    const reverted = events.find((e: any) => e?.kind === "cancellation_reverted");
    expect(reverted).toBeTruthy();
    expect(reverted.data.refundRefusedByProvider).toBe(true);
    expect(String(reverted.data.refundRefusal)).toMatch(/provider refused the refund/);
  });

  it("leaves the row to the sweep when the undo's own pin misses, and does not retry it", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    // The claim lands; the undo finds the figures it pinned are no longer the row's - a case
    // decision or a settlement wrote a different cap between the two - so its where matches nothing.
    let write = 0;
    tx.orders.updateMany.mockImplementation(async () => (++write === 1 ? { count: 1 } : { count: 0 }));

    const { res } = await run(order);

    // The buyer is told the order was left as it is, not that it was put back: the release did not
    // land, so the row is still Cancelled with a pending refund.
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json.mock.calls[0][0].message).toMatch(/changed in the meantime/i);

    // One attempt at the undo and no second one. A miss here is the hand-off, not a failure to
    // retry: the row stays Cancelled with a pending refund, which is the state the settle sweep
    // selects and sends, and a retry would be this request fighting that path for the row.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(2);

    // Nothing claims the order went back. The reverted event is appended only when the guarded
    // write landed, so a miss leaves the log saying cancelled and nothing else.
    const kinds = tx.order_events.create.mock.calls.map((c: any) => c[0]?.data?.kind ?? c[0]?.kind);
    expect(kinds).toContain("cancelled");
    expect(kinds).not.toContain("cancellation_reverted");
  });

  it("writes the refused SEND arm's kind beside its stamp, and the two cannot disagree", async () => {
    // The other half of the pair. The send was made and the provider answered that it will not send
    // it - a throw carrying `providerRefusal`, which is the only answer that makes the stamp true.
    // The row then carries the stamp AND the kind, which is what keeps null meaning "no refusal".
    processRefund.mockRejectedValue(Object.assign(new Error("the provider refused"), { providerRefusal: "failed" }));
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    const { res } = await run(order);
    expect(res.status).toHaveBeenCalledWith(200);

    // The arm's write is the transaction's, not the root client's: the refund record is written in
    // the same transaction as the claim that cancels the order.
    const written = tx.orders.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data)
      .find((data: any) => data && "refundRefusalKind" in data);
    expect(written).toBeDefined();
    expect(written.refundRefusalKind).toBe("refused_send");
    // The stamp and the kind are one fact written twice, so they cannot say different things.
    expect(written.refundProviderRefusedAt).toBeInstanceOf(Date);
  });

  it("leaves the cap on the row when the provider refused the request, because that refund is still owed", async () => {
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("provider-unreadable-permanent");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    const { res } = await run(order);
    expect(res.status).toHaveBeenCalledWith(200);

    // The claim only. A refused request is a refund a person still has to send, so there is no
    // undo here and nothing to release: the cap and the note have to survive.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    const claimed = { ...order, ...tx.orders.updateMany.mock.calls[0][0].data };
    expect(claimed.refundOwedMinor).toBe(10000);
    expect(claimed.refundNote).toEqual(expect.any(String));
    expect(refundStillOwedMinor(claimed)).toBe(10000);
    expect(refundOwedReading(claimed)).toEqual({ kind: "priced", owedMinor: 10000 });
    // The claim's write, not the arm's. `tx.orders.updateMany` is the projection write
    // `recordOrderEvent` makes inside the claim's transaction (`order-cancel.ts:404`), and it sets
    // `pending`; the arm's own write goes through the bare client at `orders.ts:10142`, because the
    // refund attempt runs after the claim has committed. So this case measures the claim, which is
    // what its title is about - the cap it leaves on the row - and the arm's write is the case below.
    const { REFUND_QUEUE_LISTED_STATUSES } = require("../../apps/order-service/src/utils/refund-queue-statuses");
    expect(claimed.refundStatus).toBe("pending");
    expect(REFUND_QUEUE_LISTED_STATUSES).not.toContain(claimed.refundStatus);
  });

  it("writes the cancel door's provider-unreadable-permanent row as manual, on a status the refund queue lists", async () => {
    // The arm at `orders.ts:10126` is the only branch onto this rail that writes `manual`, and no
    // case drove it: the case above mounts the same fixture shape but asserts on the claim's write.
    // Two clients, two facts - the claim writes `pending` on `tx` inside the transaction that
    // cancels the order, and the arm writes `manual` on the bare client after that commit, because
    // a provider call cannot be held inside a database transaction.
    //
    // The queue listing is the point of the row: a refusal written on a status the queue does not
    // list is a refund nobody sends, and the buyer is told a person will look at it.
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("provider-unreadable-permanent");
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    const { res } = await run(order);
    expect(res.status).toHaveBeenCalledWith(200);

    // The arm's own write, on the bare client rather than the transaction handle.
    const armWrites = db.orders.updateMany.mock.calls.filter(
      (call: any) => call[0]?.data?.refundStatus === "manual",
    );
    expect(armWrites).toHaveLength(1);
    const armData = armWrites[0][0].data;
    expect(armData.refundStatus).toBe("manual");
    // No refusal stamp, because nothing was refused. This arm is the pre-flight check answering
    // permanently - a refused CHECK, with no send attempted - and the stamp is what
    // `providerRefusedRefund` reads to tell the buyer the provider refused the refund, the admin
    // the word `manual_refused`, and the log a refusal that did not happen.
    // Written null rather than left alone: a `manual` write decides the stamp's fate, and this is
    // the arm that decided it, so a stamp left behind by an earlier write cannot pair with it.
    expect(armData.refundProviderRefusedAt).toBeNull();
    // And the positive half: the refusal this row did get is a refused CHECK. Without this
    // assertion the arm could write `refused_send` - the exact regression the column exists to
    // prevent - and every gate would stay green, because the queue's sentence would still name a
    // refusal. The value is what tells a reader which one.
    expect(armData.refundRefusalKind).toBe("refused_check");
    // And the reading, which this arm wrote nowhere before: the provider WAS asked - `refunds.list`
    // answered - so null said nobody asked, the opposite of what this arm knows. `unknown` with a
    // time is what the sweep writes for the same answer and what the record path writes for the
    // returned spelling of this reason.
    expect(armData.refundProviderState).toBe("unknown");
    expect(armData.refundProviderReadAt).toBeInstanceOf(Date);
    expect(armData.refundNote).toMatch(/refused the refund-state request permanently/i);

    const { REFUND_QUEUE_LISTED_STATUSES } = require("../../apps/order-service/src/utils/refund-queue-statuses");
    expect(REFUND_QUEUE_LISTED_STATUSES).toContain(armData.refundStatus);

    // `pending` is true on this arm and means nothing on its own: the only field that says a person
    // has it is `manual`, and a consumer that reads only `pending` will believe a job is watching a
    // refund that no job will send. The reason string is what this arm reports alongside it.
    // The truthful reason for a refused check: `provider-refused-send` would say a send was
    // refused, and no send happened here. The case door reads it as `unverified`, the state whose
    // settle route asks a person to acknowledge that the provider was never read.
    expect(res.json.mock.calls[0][0].refund.manualReason).toBe("provider-unreadable-permanent");

    // And the claim still wrote `pending`, once, on the transaction handle: this case cannot pass
    // by the claim having changed instead of the arm having written.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
  });

  it("records the refused check when the provider answer comes back as a RESULT rather than a throw", async () => {
    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable-permanent",
      message: "The provider refused the refund-state check permanently.",
    });
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };
    const rowAsRead = {
      ...order,
      refundStatus: "pending",
      refundedMinor: 0,
      refundSettledMinor: 0,
      stateVersion: 0,
      stateProjection: null,
    };
    db.orders.findUnique.mockResolvedValue(rowAsRead);
    tx.orders.findUnique.mockResolvedValue(rowAsRead);

    const { res } = await run(order);
    expect(res.status).toHaveBeenCalledWith(200);

    const manual = tx.orders.updateMany.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data?.refundStatus === "manual");
    expect(manual).toHaveLength(1);
    expect(manual[0].refundProviderRefusedAt).toBeNull();
    expect(manual[0].refundRefusalKind).toBe("refused_check");
    // The same pair the thrown arm writes, for the same reason: the reason is permanent but the
    // provider still gave no state, so the reading is `unknown` and it is dated.
    expect(manual[0].refundProviderState).toBe("unknown");
    expect(manual[0].refundProviderReadAt).toBeInstanceOf(Date);
  });

  it("marks the row unverified, with its event, when the send's answer is lost and the probe cannot read the provider", async () => {
    // Both facts are missing on this arm: the send threw with no marker (`processRefund` marks only
    // the provider's own two words, so a timeout carries nothing), and the check that follows threw
    // as well, so `refundAnswer` stays at the "provider-unreadable" it starts at. The row used to be
    // left `pending` with nothing appended - a refund the provider may be holding, reading the
    // sweep's retry word, with no event to date the doubt. It is `unverified` now, and the event
    // commits with the status, which is the clock the sweep's escalation reads.
    processRefund.mockRejectedValue(new Error("provider timeout"));
    refundAlreadyIssued.mockRejectedValue(new Error("provider timeout"));
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    const { res } = await run(order);

    // The sentence to the buyer is unchanged, because it is still true: a job keeps checking the
    // row. `unverified` is one of the states the sweep selects, so nothing stops being watched.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].refund.pending).toBe(true);

    // Through `recordOrderEventIn`, so the projection and the append land on one handle: the row's
    // write is on the transaction, not the bare client.
    const unverifiedWrites = tx.orders.updateMany.mock.calls.filter(
      (call: any) => call[0]?.data?.refundStatus === "unverified",
    );
    expect(unverifiedWrites).toHaveLength(1);
    expect(unverifiedWrites[0][0].data.refundNote).toBe(UNVERIFIED_REFUND_NOTE);

    const appended = tx.order_events.create.mock.calls.map((c: any) => c[0]?.data ?? c[0]);
    const marked = appended.filter((e: any) => e?.kind === "refund_unverified");
    expect(marked).toHaveLength(1);
    // The figure the send would have moved, so a person reading the event knows what is in doubt
    // rather than only that something is.
    expect(marked[0].data.amountMinor).toBe(10000);
    // Named for this door, so a row marked here is not read as the sweep's own transition. The key
    // carries the discriminator, with the position the fact was recorded at.
    expect(marked[0].idempotencyKey).toContain("refund_unverified:");
    expect(marked[0].idempotencyKey).toContain("case-refund-unverified");

    // And nothing here hands it to a person: a hand refund is an answer, and this arm has none.
    expect(
      tx.orders.updateMany.mock.calls.filter((call: any) => call[0]?.data?.refundStatus === "manual"),
    ).toHaveLength(0);
  });

  it("writes the provider's reading as unknown, with its time, when the send's pre-flight could not read it", async () => {
    // The returned arm, not the thrown one. `processRefund` catches its own pre-flight
    // `refunds.list` failure and returns `manual` with `manualReason: "provider-unreadable"`, so the
    // catch in this door never runs, its own check never runs, and the row is written below with
    // `refundStatus: "manual"`. Before this, both provider columns were null on that row - the shape
    // of a cancellation nobody asked the provider about - while the sweep recorded the same answer
    // as `unknown`. Measured on ORD-1047: manual, null, null, null.
    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable",
      message: "The payment provider could not be read, so no refund was sent; a person has to check the provider and settle it.",
    });
    const order = {
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      refundedMinor: 0,
      refundSettledMinor: 0,
    };

    const { res } = await run(order);

    expect(res.status).toHaveBeenCalledWith(200);
    const manual = tx.orders.updateMany.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data?.refundStatus === "manual");
    expect(manual).toHaveLength(1);
    // Asked and could not tell, which is a fact about the money; null is nobody asked.
    expect(manual[0].refundProviderState).toBe("unknown");
    // Written with the reading, because the write dates every non-null one. This is the reason the
    // fix is one expression rather than a second field.
    expect(manual[0].refundProviderReadAt).toBeInstanceOf(Date);
    // Nothing was refused: a transient read failure is not a refusal, and a kind here would make
    // `providerRefusedRefund` tell the buyer the provider refused a refund nobody refused.
    expect(manual[0].refundRefusalKind).toBeNull();
  });

  it("writes the provider's reading as unknown when a live refund's share could not be attributed", async () => {
    // `provider-partial`: a refund is live at the provider and nothing says how much of it is this
    // order's, so the row has no number to read. The provider was asked, so the reading is `unknown`
    // and dated - null would say nobody asked. Same list, same answer as the two unreadable reasons.
    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-partial",
      message: "A refund at the provider could not be attributed to this order, so a person has to settle it.",
    });
    const order = { ...baseOrder, status: "Paid", paymentMethod: "Credit Card", refundedMinor: 0, refundSettledMinor: 0 };

    const { res } = await run(order);

    expect(res.status).toHaveBeenCalledWith(200);
    const manual = tx.orders.updateMany.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data?.refundStatus === "manual");
    expect(manual).toHaveLength(1);
    expect(manual[0].refundProviderState).toBe("unknown");
    expect(manual[0].refundProviderReadAt).toBeInstanceOf(Date);
    // Nothing was refused, so no kind: this is a reading, not a refusal.
    expect(manual[0].refundRefusalKind).toBeNull();
  });

  it("writes the provider's reading as unknown when its answer could not be attributed to any order", async () => {
    // `provider-unattributable`: refunds exist at the provider and none can be tied to this order.
    // The provider was asked and gave nothing this row can use, so the reading is `unknown` - the
    // fourth of the four reasons in the one list, and the one a hand-written pair of conditions kept
    // missing.
    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unattributable",
      message: "The provider's refunds could not be attributed to any order, so a person has to settle it.",
    });
    const order = { ...baseOrder, status: "Paid", paymentMethod: "Credit Card", refundedMinor: 0, refundSettledMinor: 0 };

    const { res } = await run(order);

    expect(res.status).toHaveBeenCalledWith(200);
    const manual = tx.orders.updateMany.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data?.refundStatus === "manual");
    expect(manual).toHaveLength(1);
    expect(manual[0].refundProviderState).toBe("unknown");
    expect(manual[0].refundProviderReadAt).toBeInstanceOf(Date);
    expect(manual[0].refundRefusalKind).toBeNull();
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
      .mockImplementationOnce(async (fn: any) => fn(asTransactionHandle(tx)))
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
      .mockImplementationOnce(async (fn: any) => fn(asTransactionHandle(tx)))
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
    // Three writes now, and none of them is an undo: the claim, the settled arm's raise, and the
    // projection refresh that follows the raise. The raise carries no status of its own - it is
    // guarded on the status the claim wrote - so the count moved for a write that states money
    // rather than a second decision about the order.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(3);
    // The sibling case's rule: a write with no `status` of its own is not a decision about the
    // order. Asserting "not Paid" would pass on a write carrying "Cancelled" or "refunded".
    const statusless = tx.orders.updateMany.mock.calls.filter((call: any) => call[0]?.data?.status === undefined);
    expect(statusless).toHaveLength(2);
    expect(tx.orders.updateMany.mock.calls[1][0].data).toHaveProperty("refundedMinor");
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
    // The claim, once. The refund record's write rides the same handle now that it shares the
    // log append's transaction, so a count on the handle is not the claim's alone.
    const claim = tx.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .filter((args: any) => args?.data?.status === "Cancelled");
    expect(claim).toHaveLength(1);
    expect(claim[0].data.refundStatus).toBe("pending");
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
    // The answer carries the money, not an instruction. This arm could not attribute the provider's
    // answer, so nothing on the row tells a person to send - and the sentence is the pending one
    // with `unreadable`, which says the refund has not been confirmed and promises no one will send
    // it. `manual: true` used to be here because the row was queued for a person; that was true of a
    // row that instructed someone, and this one no longer does.
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        refund: { refunded: false, pending: true },
        message: expect.stringContaining("We have not been able to confirm this refund yet"),
      }),
    );
    // Claimed once and never undone - nobody can say the money did not move - and the arm's own
    // write is the second one. Nothing is appended for the cap, so there is no third write and no
    // second snapshot: the obligation lives on the column.
    // The arm's cap is a plain client write - one row, nothing to hold together - and the claim is
    // the transaction's. Each is a different fact and each is asserted where it lands.
    const capWrites = db.orders.updateMany.mock.calls
      .map((call: any) => call[0])
      .filter((call: any) => call?.data && "refundStatus" in call.data && call.data.refundStatus === null);
    expect(capWrites).toHaveLength(1);
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    // One snapshot, for the one event: the claim's `cancelled`. Nothing is appended for the cap.
    const projectionWrites = tx.orders.updateMany.mock.calls
      .map((call: any) => call[0]?.data)
      .filter((data: any) => data && "stateProjection" in data);
    expect(projectionWrites).toHaveLength(1);
    // The seller's stock and payout changed even though the refund did not clear,
    // and the buyer is not left with "will be settled shortly" and silence.
    const receivers = db.notifications.create.mock.calls.map((c: any[]) => c[0].data.receiverId);
    expect(receivers).toEqual(["seller-1", "user-1"]);
    expect(db.notifications.create.mock.calls[0][0].data.message).toContain("stock is back");
  });

  it("records the cap on the column and appends no commitment, because nothing moved", async () => {
    // The property is the split the 22 Dec decision draws (todo-01MA3WQ01HSKJARSNHSD59VYZA): the log
    // records what happened to the money, the column is the current figure. This arm moves no money -
    // it records an obligation - so the column carries the cap and the log carries no `refund_committed`
    // for it. An earlier version of this cut appended one, handing `recordRefundMovementIn` a movement
    // of the whole cap while the column moved by zero, which is the module's own definition of an event
    // the row does not carry; and an admin page renders the fold's `committedMinor` beside the column's
    // `refundedMinor` (`apps/admin-ui/src/app/order/[id]/page.tsx:204`, `:328`), so the append showed
    // committed money the column said was not there.
    processRefund.mockRejectedValue(new Error("timeout"));
    refundAlreadyIssued.mockResolvedValue("unattributable");
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    const appended = tx.order_events.create.mock.calls.map((call: any) => call[0]?.data ?? call[0]);
    expect(appended.filter((event: any) => event?.kind === "refund_committed")).toHaveLength(0);

    // The figure is on the column, which is where a current obligation belongs: baseOrder is 100 EGP
    // and nothing has settled, so the cap is the whole total in piastres.
    const written = db.orders.updateMany.mock.calls
      .map((call: any) => call[0]?.data)
      .find((data: any) => data && "refundStatus" in data && data.refundStatus === null);
    expect(written).toBeDefined();
    expect(written.refundOwedMinor).toBe(10000);
    expect(written.refundOwedSource).toBe("cap");
    // And the reader that needs the obligation prices it from that column.
    const { refundOwedReading } = require("@packages/utils/order-status");
    expect(refundOwedReading({ ...baseOrder, ...written, refundStatus: null })).toEqual({
      kind: "priced",
      owedMinor: 10000,
    });
  });

  it("says the cap did not land when the row moves under the arm's write", async () => {
    // The miss is a real answer, not a silence: the cancellation stands and the buyer is told the
    // refund is with a person either way, so nothing retries the write - what is lost is the record,
    // and a cap nobody wrote looks exactly like a cap whose log entry did not land unless the miss is
    // said out loud.
    processRefund.mockRejectedValue(new Error("timeout"));
    refundAlreadyIssued.mockResolvedValue("unattributable");
    // The arm's write is the one whose data puts the status back to null - the where is the record's
    // own pin (`refundRecordWhere`), so the data is what names this write.
    db.orders.updateMany.mockImplementation(async ({ data }: any) =>
      data && "refundStatus" in data && data.refundStatus === null ? { count: 0 } : { count: 1 },
    );
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    const logged = (globalThis as any).__logger.error.mock.calls.map((call: any[]) => String(call[0]));
    expect(logged.some((line: string) => line.includes("did not land"))).toBe(true);
  });

  it("appends nothing when the arm records no figure, because a zero commitment is not a fact", async () => {
    // The other half: a row whose cap prices nothing carries no cap and no event. Without this case
    // the append above could be firing on every unattributable answer, recording a commitment of
    // zero on a row that owes nothing.
    processRefund.mockRejectedValue(new Error("timeout"));
    refundAlreadyIssued.mockResolvedValue("unattributable");
    // Nothing left to send: the order's whole payment already went back.
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1", refundedMinor: 10000 });

    const appended = tx.order_events.create.mock.calls.map((call: any) => call[0]?.data ?? call[0]);
    expect(appended.filter((event: any) => event?.kind === "refund_committed")).toHaveLength(0);
    const written = db.orders.updateMany.mock.calls
      .map((call: any) => call[0]?.data)
      .find((data: any) => data && "refundStatus" in data && data.refundStatus === null);
    expect(written).toBeDefined();
    expect(written.refundOwedMinor).toBeNull();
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
    // The refund record's write is the one that fails: it is the write that would have set
    // the status, and it shares the transaction the log append opens. That transaction is
    // the claim's too, so the failure is aimed at the record's write rather than at the
    // handle's next call: the record's where is the one with no status at the top of it -
    // the claim's pins the status it claims from - and it is the write this case is about.
    // Both handles answer it, because which one carries the record's write is not what this
    // case is measuring.
    const isTheRefundRecord = (where: any) =>
      where && !("status" in where) && JSON.stringify(where).includes("refundSettledMinor");
    const failTheRecord = async ({ where }: any) =>
      isTheRefundRecord(where) ? Promise.reject(new Error("mongo down")) : { count: 1 };
    db.orders.updateMany.mockImplementation(failTheRecord);
    tx.orders.updateMany.mockImplementation(failTheRecord);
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
      `Order ORD-1042 was cancelled. You will still be refunded; our team has been told and will review it. Our team pays these back by hand rather than through your payment method.`,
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
      // The provider answered with something that is not this order's to act on (`unattributable`),
      // which is the same arm as `no-provider`: the refund is with a person, so the buyer reads the
      // manual sentence. It used to read the pending one, and the order used to be written
      // `pending` - which the reconcile sweep retries four times and then abandons, and which the
      // refund queue never lists. A row on no clock, telling the buyer the machine was watching it.
      unattributable: `${oidText} We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.`,
      manual: `${oidText} You will still be refunded; our team has been told and will review it. Our team pays these back by hand rather than through your payment method.`,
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
      if (state === "unattributable") {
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
      if (state === "unattributable") {
        // And the row itself carries no instruction: the arm could not read the provider, so it
        // writes no queue word at all. It carries the owed figure instead, which is what keeps the
        // money visible without telling a person to pay it.
        // On the root client, where the arm writes it: one conditional write, no transaction and no
        // commitment. The cap is the record, and it is the column a later decision reads.
        const written = db.orders.updateMany.mock.calls
          .map((c: any[]) => c[0].data)
          .find((d: any) => d && "refundStatus" in d && d.refundStatus === null);
        expect(written).toBeDefined();
        expect(written.refundStatus).toBeNull();
        expect(REFUND_QUEUE_STATUSES).not.toContain(written.refundStatus);
      }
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
      // The write records the attempt this door is making: a stamp means it was refused, a null
      // means it was not. On this arm nothing was refused, and the kind column says the same thing
      // in its own words - no refusal happened here, so it is null like the stamp.
      expect.objectContaining({
        data: { refundStatus: null, refundProviderRefusedAt: null, refundRefusalKind: null },
      }),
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
  const holdRow = (
    initial: Record<string, any>,
    // Every write attempt on either handle, with the phase it happened in. A case that has to say
    // "nothing was written after the provider answered" cannot read that off the row: a write that
    // lands and a write that misses both leave a row behind, and the refusal this describe is about
    // is the absence of the attempt rather than the shape of its data.
    log?: { phase: string; writes: { phase: string; data: any; landed: boolean }[] },
  ) => {
    const row: Record<string, any> = { ...initial };
    db.orders.findUnique.mockImplementation(async () => ({ ...row }));
    // Both handles write the same row, because in the database they are one collection: the
    // refund record's write moved into the transaction the log append opens, and a fake that
    // evaluated the where on only one of them would let the record land unchecked.
    const writeMany = async ({ where, data }: any) => {
      const landed = matches(where, row);
      log?.writes.push({ phase: log.phase, data, landed });
      if (!landed) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    };
    db.orders.updateMany.mockImplementation(writeMany);
    tx.orders.updateMany.mockImplementation(writeMany);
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
    // The claim's own figures are what the row holds, and the record did not price over
    // them: it would have written the amount owed as zero - the total less the ten
    // thousand a case recorded as settled - and the base as that settled figure. Both are
    // the claim's here, which is what "the record was not written" looks like on a row the
    // claim has already touched.
    expect(row.refundOwedMinor).toBe(10_000);
    expect(row.refundSettledBaseMinor).toBe(0);
    expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/records a settled refund/));
  });

  // The refusal list is three states, and this drives all three through the cancel door: `refunded`
  // is money back, `disputed` is the bank deciding about the same money, `manual_pending` is a case
  // that has recorded the amount it is about to pay. What the list promises is that **no write
  // happens** on such a row, not that a write happens with a different value, so that is what this
  // asserts: on both handles, nothing is written after the provider answered. The case above pins
  // the figures on the `manual_pending` arm, and it would still pass on a tree that turned the
  // refusal into a rewrite carrying those same figures - this is the one that would not.
  it.each(["refunded", "disputed", "manual_pending"])(
    "writes nothing on a row whose status as read is %s, and tells the buyer the record is missing",
    async (statusAsRead) => {
      const log = { phase: "before-provider", writes: [] as { phase: string; data: any; landed: boolean }[] };
      const row = holdRow(
        {
          ...baseOrder,
          status: "Paid",
          paymentMethod: "Credit Card",
          paymentIntentId: "pi_1",
          refundedMinor: 0,
          refundSettledMinor: 0,
        },
        log,
      );
      processRefund.mockImplementation(async () => {
        // The other writer lands while the refund call is in flight, which is the window the
        // re-read exists for: a case decision recording its amount, a dispute opening, or the
        // provider's own settlement arriving as a webhook. The row's status is the only thing that
        // moves - the claim already wrote its "pending" and its cap, and both stay.
        row.refundStatus = statusAsRead;
        log.phase = "after-provider";
        return { refunded: true, message: "Stripe refund issued successfully." };
      });

      const { res } = await cancel();

      expect(res.status).toHaveBeenCalledWith(200);
      // The whole assertion: no write on either handle once the provider has answered.
      expect(log.writes.filter((write) => write.phase === "after-provider")).toEqual([]);
      // The row keeps the other writer's state, which is the same fact read from the row.
      expect(row.refundStatus).toBe(statusAsRead);
      expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/records a settled refund/));
      // And the buyer is told the record is missing rather than that the refund was issued, on all
      // three arms rather than on the one the older case drives.
      const buyer = db.notifications.create.mock.calls
        .map((call: any[]) => call[0].data)
        .find((data: any) => data.receiverId === "user-1");
      expect(buyer.message).toContain("has not been recorded on the order yet");
      expect(buyer.message).not.toContain("The payment was refunded");
    },
  );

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
    // The record would have written "refunded" and cleared the amount owed. Neither is on
    // the row: the claim's "pending" and its cap are, because the compare-and-set missed.
    expect(row.refundStatus).toBe("pending");
    expect(row.refundOwedMinor).toBe(10_000);
    expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/the row moved under the write/));
    // And the buyer is told the record is missing, not that the refund was issued.
    const buyer = db.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.receiverId === "user-1");
    expect(buyer.message).toContain("has not been recorded on the order yet");
    expect(buyer.message).not.toContain("The payment was refunded");
  });

  it("refuses the record when a status-only writer moves the status under the pin", async () => {
    // The pin binds the status the re-read saw, so a writer that sets one between that read
    // and the write cannot land under it. On this route the status the re-read sees is the
    // claim's "pending": a paid order's claim writes it before the refund is attempted. The
    // where's absence arm - the shape the admin's own refund route reaches, where no claim
    // runs first - is pinned in optional-column-filters.spec.ts and measured against a
    // server in refund-record-where-live.spec.ts.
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

    // The status-only writer's answer is the row's, and this record did not land on top of
    // it.
    expect(row.refundStatus).toBe("manual");
    expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/the row moved under the write/));
  });
});

describe("the refund the cancel commits is a fact in the order's log", () => {
  // The column the cancel writes (`refundStatus`, and the cap beside it) is read by the
  // refund queue, the sweep and a case; the log is read by everything that folds it - the
  // buyer's own money line, the seller's view. Before this write the two disagreed on every
  // cancelled order: the queue was holding a refund the log said nothing about, so the fold
  // read `paid` and the buyer's card said the shop had their payment while a person still
  // owed it back.
  const logged = () => (globalThis as any).__logger as { error: jest.Mock };

  const written = () =>
    tx.order_events.create.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((row: any) => row?.kind === "refund_committed");

  // The log the route actually wrote, folded by the one fold every screen uses.
  const foldedLog = () =>
    deriveOrderState(
      tx.order_events.create.mock.calls.map((call: any[], at: number) => ({
        seq: at + 1,
        kind: call[0].data.kind,
        actorType: call[0].data.actorType,
        at: call[0].data.at,
        data: call[0].data.data,
      })),
    );

  it("records the commitment when the cash was collected and a person hands it back", async () => {
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Cash on Delivery" });

    const [event] = written();
    expect(event).toBeDefined();
    // The figure the column records, not a figure of the log's own: the fold counts no figure
    // from this kind, so the amount is here for a person reading the log. The window is the
    // column's own word under the name every other writer of this event already uses, and the
    // fold reads it - without it a hand refund folds to the provider's sentence.
    expect(event.data).toEqual({ amountMinor: 10_000, window: "manual" });
    // Whoever ended the order, which is the actor the cancellation itself was recorded under.
    expect(event.actorType).toBe("buyer");
    expect(event.actorId).toBe("user-1");
    // The position this cancellation was recorded from. A cancellation the provider's refusal
    // reverted and a later one are two commitments, so the key cannot be the kind alone.
    expect(event.idempotencyKey).toBe(`refund_committed:${oid}:cancel:v0`);
  });

  it("records it under the operator when an operator ended the order", async () => {
    db.orders.findUnique.mockResolvedValue({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Cash on Delivery",
    });
    const res = makeRes();
    await cancelOrder(
      { params: { orderId: oid }, user: { id: "admin-1" }, role: "admin", body: { reason: "buyer asked us to" } } as any,
      res,
      jest.fn(),
      { asAdmin: true },
    );

    const [event] = written();
    expect(event?.actorType).toBe("admin");
    expect(event?.actorId).toBe("admin-1");
  });

  it("records it for a card refund the provider has accepted and not settled", async () => {
    processRefund.mockResolvedValue({ refunded: false, pending: true, message: "processing" });
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    expect(written().map((event: any) => event.data)).toEqual([
      { amountMinor: 10_000, window: "pending" },
    ]);
  });

  it("commits the remainder, not the total, on an order that already carries a commitment", async () => {
    // A case decision can record a reservation on the row before the buyer cancels: 40.00
    // committed and nothing settled. The claim raises `refundedMinor` from that to the total,
    // so what this cancellation commits - and what a person hands back - is the 60.00
    // remainder. A settled partial cannot reach this door: refundOnRecordRefusal refuses it
    // while a remainder is left to price on money that has already gone back.
    await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Cash on Delivery",
      refundedMinor: 4_000,
      refundSettledMinor: 0,
    });

    const [event] = written();
    const record = tx.orders.updateMany.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data?.refundStatus === "manual");
    // The column still ends at the whole total: the cancellation owes the buyer all of it.
    expect(record.refundedMinor).toBe(10_000);
    expect(record.refundOwedMinor).toBe(6_000);
    // And the log commits the movement, which is the figure the row's own `refundOwedMinor`
    // carries - not the 100.00 total, and not the 40.00 the row already carried.
    expect(event.data.amountMinor).toBe(6_000);
    expect(event.data.amountMinor).toBe(record.refundOwedMinor);
  });

  it("folds to money owed, with no figure counted as returned", async () => {
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Cash on Delivery" });

    const state = foldedLog();
    // The window this cancellation names is `manual` - a person hands the cash back - so the fold
    // answers the hand state and not the provider one. Before the fold read the window, this row
    // folded to `refund_pending` and the buyer's line promised a provider check on a payout no
    // provider was making.
    expect(state?.moneyState).toBe("refund_manual");
    // A commitment is not money that moved. The figure lives on the row (`refundOwedMinor`)
    // and in the event's data; the fold must not count it as returned.
    expect(state?.refundedMinor).toBe(0);
  });

  it("records nothing when the cash was never collected", async () => {
    // Nothing was ever taken, so there is no refund to commit - and no status on the row
    // either. A commitment here would be a debt the shop never owed.
    await run({ ...baseOrder, status: "Pending", paymentMethod: "Cash on Delivery" });

    expect(written()).toHaveLength(0);
  });

  it("records nothing when the bank already took the payment back", async () => {
    await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      chargebackLostAt: new Date("2026-01-02T10:00:00Z"),
    });

    expect(written()).toHaveLength(0);
  });

  it("records nothing when the refund settled on the way out", async () => {
    // A settled refund's fact is `refund_settled` with the money that moved, and on this
    // order that event is a case decision's to write. A commitment appended here would sit
    // in the log beside it saying a refund was owed after it had been paid.
    processRefund.mockResolvedValue({ refunded: true, message: "Stripe refund issued successfully." });
    await run({ ...baseOrder, status: "Paid", paymentMethod: "Credit Card", paymentIntentId: "pi_1" });

    expect(written()).toHaveLength(0);
  });

  it("records nothing when the record's own claim misses", async () => {
    // The append rides the record's claim: a column write that does not land leaves no fact
    // in the log either. A log that recorded a commitment the row never made is the same
    // drift in the other direction, and it is the one a second write could not avoid.
    tx.orders.updateMany.mockImplementation(async ({ where }: any) =>
      where && !("status" in where) ? { count: 0 } : { count: 1 },
    );

    await run({ ...baseOrder, status: "Paid", paymentMethod: "Cash on Delivery" });

    expect(written()).toHaveLength(0);
    expect(logged().error).toHaveBeenCalledWith(expect.stringMatching(/the row moved under the write/));
    // And the two are one transaction rather than two writes in a row: the record's columns
    // are written on the handle the append's transaction opened, so a failure on either side
    // rolls the other back. Written as two writes, a column that landed and an append that
    // failed leaves the drift this change removes.
    const recordWriteOn = (handle: jest.Mock) =>
      handle.mock.calls.filter((call: any[]) => {
        const where = call[0]?.where;
        return where && !("status" in where);
      });
    expect(recordWriteOn(tx.orders.updateMany)).toHaveLength(1);
    expect(recordWriteOn(db.orders.updateMany)).toHaveLength(0);
  });
});

// A cash-on-delivery order that carries a loss marker owes nothing, exactly as a card order
// does: the bank has already taken the payment back, so there is nothing left to hand over.
// The cash arm answered "manual" without asking the loss question, so one request wrote a hand
// refund of the whole order, its cap and a refund_committed event in the same transaction that
// told the buyer no refund was owed.
describe("a paid cash-on-delivery order whose payment the bank already took back", () => {
  // The record write is the one whose where carries no status: the claim's does, so the two are
  // told apart by what they pin rather than by the order they happen in.
  // Either handle: the write joins the append's transaction when it has an event to record and
  // takes the root client when it does not, so a case that only looks at one handle sees nothing
  // on exactly the branch it is testing.
  const recordWrites = () =>
    [...tx.orders.updateMany.mock.calls, ...db.orders.updateMany.mock.calls]
      .filter((call: any[]) => {
        const where = call[0]?.where;
        return where && !("status" in where);
      })
      .map((call: any[]) => call[0]?.data);

  const committedEvents = () =>
    tx.order_events.create.mock.calls
      .map((call: any[]) => call[0]?.data)
      .filter((data: any) => data?.kind === "refund_committed");

  // Both markers are the record: chargebackLossRecorded answers true on either one alone, and
  // the two are written separately by different closes, so each is driven on its own.
  const lossMarkers: Array<{ name: string; order: Record<string, any> }> = [
    { name: "the timestamp", order: { chargebackLostAt: new Date("2026-12-10T00:00:00.000Z") } },
    { name: "the amount", order: { chargebackLostMinor: 50000 } },
  ];

  for (const marker of lossMarkers) {
    it(`records no refund when only ${marker.name} says the bank took the money back`, async () => {
      const { res } = await run({
        ...baseOrder,
        total: 500,
        status: "Paid",
        paymentMethod: "Cash on Delivery",
        ...marker.order,
      });

      expect(res.status).toHaveBeenCalledWith(200);
      const body = res.json.mock.calls[0][0];
      expect(body.message).toBe(CHARGEBACK_LOSS_NO_REFUND_NOTE);
      expect(body.refund.refunded).toBe(false);
      expect(body.refund.pending).toBe(false);
      // Nothing was asked of the provider, and nothing was queued for a person to send.
      expect(processRefund).not.toHaveBeenCalled();
      const written = recordWrites();
      expect(written).toHaveLength(1);
      expect(written[0].refundStatus).toBeNull();
      expect(written[0].refundOwedMinor ?? null).toBeNull();
      expect(written[0].refundedMinor).toBeUndefined();
      expect(committedEvents()).toHaveLength(0);
    });
  }

  it("still records the hand refund when no loss is on the order", async () => {
    // The guard around the fix, not a symmetry change: a paid cash order with no loss marker is
    // money the shop collected and still has to hand back, and it keeps the status the refund
    // queue and the sweep read.
    const { res } = await run({
      ...baseOrder,
      total: 500,
      status: "Paid",
      paymentMethod: "Cash on Delivery",
    });

    expect(res.status).toHaveBeenCalledWith(200);
    const written = recordWrites();
    expect(written).toHaveLength(1);
    expect(written[0].refundStatus).toBe("manual");
    expect(written[0].refundOwedMinor).toBe(50000);
    expect(committedEvents()).toHaveLength(1);
  });
});

describe("the refunded figure on a settled cancellation", () => {
  const figureWrites = () =>
    [...tx.orders.updateMany.mock.calls, ...db.orders.updateMany.mock.calls]
      .map((call: any) => call[0]?.data ?? {})
      .filter((data: any) => "refundedMinor" in data);

  it("does not lower a figure a case decision has already put above the total", async () => {
    // A case decision records what the provider actually paid, so this row carries 120.00 refunded
    // against a 100.00 order. The buyer then cancels and the provider settles. The settled arm used
    // to write the total into the column absolutely, cutting 120 down to 100 - which left the
    // seller's net revenue reading higher than the money that actually went back.
    processRefund.mockResolvedValue({
      refunded: true,
      pending: false,
      message: "Stripe refund issued successfully.",
      refundId: "re_above_total",
    });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 12_000,
      refundStatus: "refunded",
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundFailedIds: [],
    });
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_above",
      total: 100,
      refundedMinor: 12_000,
      // Nothing settled yet: a case decision reserved the figure without money moving, which is
      // the shape the cancel door still allows. With the marker set the row is refused at the door
      // as a refund already on record, and the write this case is about is never reached.
      refundSettledMinor: 0,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    // Asserted as a shape rather than as an absence: a run that wrote nothing at all would pass
    // "no write sets 12000 to 10000", and writing nothing is not the behaviour. The raise moves the
    // column by the shortfall, which on this row is zero, and it is the marker that rises.
    // The record write states the status and no figure: an absolute figure there is the write that
    // cuts the row, and it happens before the raise re-reads, so the raise's own shape cannot see it.
    const record = figureWrites().find((data: any) => "refundStatus" in data);
    expect(record?.refundedMinor).toBeUndefined();
    const raise = figureWrites().find((data: any) => data.refundedMinor && typeof data.refundedMinor === "object");
    expect(raise?.refundedMinor).toEqual({ increment: 0 });
    expect(raise?.refundSettledMinor).toBeDefined();
  });

  it("raises a figure below the total, and the settled event carries the provider's id", async () => {
    processRefund.mockResolvedValue({
      refunded: true,
      pending: false,
      message: "Stripe refund issued successfully.",
      refundId: "re_below_total",
    });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 0,
      refundStatus: "refunded",
      refundSettledMinor: 0,
      refundSettledIds: [],
      refundFailedIds: [],
    });
    const { res } = await run({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_below",
      total: 100,
      refundedMinor: 0,
      refundSettledMinor: 0,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    const raise = figureWrites().find((data: any) => data.refundedMinor && typeof data.refundedMinor === "object");
    expect(raise?.refundedMinor).toEqual({ increment: 10_000 });
    const settled = tx.order_events.create.mock.calls
      .map((call: any) => call[0]?.data ?? {})
      .find((data: any) => data.kind === "refund_settled");
    expect(settled?.data?.refundKey).toBe("re_below_total");
  });
});

  it("refuses to record a figure the provider moved past while the request was out", async () => {
    // The door priced the request from this row before the claim and before the provider round
    // trip: nothing settled. The provider then moved the whole 100.00. The raise re-reads the row
    // inside its own transaction and finds 40.00 of it already settled, so the unpinned version
    // recorded an increment of 60.00 with a 60.00 event - the ledger counting less than the provider
    // sent, the marker left low, and a later refund able to ask for money the buyer already has.
    processRefund.mockResolvedValue({
      refunded: true,
      pending: false,
      message: "Stripe refund issued successfully.",
      refundId: "re_moved",
    });
    db.orders.findUnique.mockResolvedValue({
      ...baseOrder,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_moved",
      total: 100,
      refundedMinor: 0,
      refundSettledMinor: 0,
    });
    tx.orders.findUnique.mockResolvedValue({
      refundedMinor: 0,
      refundStatus: "refunded",
      refundSettledMinor: 4000,
      refundSettledIds: [],
      refundFailedIds: [],
    });
    // The database's compare-and-set, modelled rather than assumed: the claim lands, and a raise
    // whose where names the marker the door read misses because the row no longer carries it. This
    // is what makes the case measure the guard instead of the mock - with the pin removed, the
    // where carries only the re-read figure and the write lands, recording the 60.00 under-count.
    tx.orders.updateMany.mockImplementation(async (args: any) => {
      if (args?.data?.status !== undefined) return { count: 1 };
      return JSON.stringify(args?.where ?? {}).includes('"refundSettledMinor":0') ? { count: 0 } : { count: 1 };
    });
    const res = makeRes();
    const next = jest.fn();
    await cancelOrder({ params: { orderId: oid }, user: { id: "user-1" } } as any, res, next);

    // The cancellation stands - the money did move - and the figure is not recorded silently.
    const logged = (globalThis as any).__logger.error.mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(logged).toContain("was not raised");
    // Nothing was appended for the figure this write did not record.
    const settled = tx.order_events.create.mock.calls
      .map((call: any) => call[0]?.data ?? {})
      .filter((data: any) => data.kind === "refund_settled");
    expect(settled).toHaveLength(0);
  });
