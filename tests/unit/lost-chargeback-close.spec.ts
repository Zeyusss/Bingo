// Row 977 / #998: the way out for a chargeback the shop lost.
//
// The dispute handler stamps every order of a disputed payment and clears the
// stamp only on a win. On a loss the money is the bank's and the order stays Paid,
// so the ordinary clear refuses it twice over: it completes from
// pending_payment/abandoned, and its other arm closes as Cancelled with a refund
// on the record. Both are wrong for a lost chargeback, and the row stayed in the
// queue for good.
//
// These pin the third outcome: the stamp comes off, what the bank took is written
// on the order, and nothing else about the order changes.
jest.mock("@packages/libs/prisma", () => {
  // One double for both clients: the close's writes run inside $transaction, and these
  // cases assert on the write the route made, not on which client carried it.
  const db: any = {
    // The close asks its guard as a read before it releases anything; these fixtures are the
    // row the close is for, so it answers one.
    orders: { findUnique: jest.fn(), findMany: jest.fn(async () => []), updateMany: jest.fn(), count: jest.fn().mockResolvedValue(1) },
    // The close names the dispute it records and the figure is recomputed from the seller ledger
    // (row 2054), so the ledger read has to answer. Empty by default: a case that wants a figure
    // supplies its own debits.
    // The close reads the order's own chargeback debit back out of the ledger on a row that names
    // no dispute, and the figure it writes is that debit. A case that wants a capped figure
    // installs its own; the default answers "no debit", which is the row whose loss the ledger
    // never wrote.
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    // The close writes the loss onto the order's own log, in the same transaction as the
    // columns. These cases assert on the columns, so the fake answers a fresh append.
// A row carrying the version the write lands on. An empty `{ value: {} }` is a row with no
// version - the state the write exists to remove - and the writer now refuses it.
    $runCommandRaw: async () => ({ value: { stateVersion: 1 } }),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    // Row 1281: the close reads the dispute record, and writes the loss onto it in the
    // same transaction as the order's own figures.
    chargeback_disputes: {
      findFirst: jest.fn(),
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    // The abandoned arm asks whether more than one case is holding money in the pooled
    // figure it assigns from. No case rows on these fixtures means one holder at most,
    // which is the ordinary shape; the case below that refuses sets two.
    // The close asks how many of the order's cases hold money, through the both-types
    // reader. Each case below sets the store it is about.
    order_cases: { aggregateRaw: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    // The close now tells the buyer on the arm that clears a refund they were owed; the hand path
    // already does, from the same copy function. Cases below assert the call, not its absence.
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  db.$transaction = jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(db)));
  return { __esModule: true, default: db };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
// The clear action's completion path is not this action's; if it is ever reached
// from here these cases say so instead of passing on a fake that answers {}.
const completeOrders = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));
const refundStateAtProvider = jest.fn();
const disputeStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  disputeStateAtProvider: (...a: any[]) => disputeStateAtProvider(...a),
}));
// The seller's debit is the ledger writer's job, proved in its own specs. What these
// cases assert is that the close asks for it, in the transaction that wrote the loss.
const syncSellerLedgerInTransaction = jest.fn();
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: (...a: any[]) => syncSellerLedgerInTransaction(...a),
}));

import prisma from "@packages/libs/prisma";
import { DISPUTE_RECONCILIATION_REASON, disputeStampWhere} from "@packages/utils/reconciliation-reason";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";
import { chargebackLossClosedBuyerCopy } from "../../apps/order-service/src/utils/chargeback-buyer-copy";
import { chargebackDisputeKeyOf } from "@packages/utils/seller-ledger";
import {
  chargebackLossStampWhere,
  chargebackWinClearData,
} from "@packages/utils/reconciliation-chargeback";
import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";

const db = prisma as any;
const ORDER_ID = "507f1f77bcf86cd799439011";
const STAMP = new Date("2026-12-06T08:00:00.000Z");

const lostChargebackOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  status: "Paid",
  shopId: "shop-1",
  userId: "buyer-1",
  isDeleted: false,
  total: 487,
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  refundStatus: "disputed",
  refundedMinor: 0,
  // What the row records as the loss. The close now reads this back instead of echoing the request,
  // so a fixture that answers nothing would make every receipt say 0.00; this is the figure the
  // close writes on the ordinary arm, and a case about the cap overrides it.
  chargebackLostMinor: 48700,
  // Null on the rows this file builds, the answer a row written before the column existed gives;
  // the case that pins the number overrides it.
  orderNumber: null,
  needsReconciliationAt: STAMP,
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  ...over,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (
  body: Record<string, any> = { reason: "Stripe shows the dispute closed as lost", amountMinor: 48700 },
  order: any = lostChargebackOrder(),
  user: any = { id: "admin-1", role: "admin" },
) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await closeLostChargeback(
    { params: { orderId: ORDER_ID }, body, user, requestId: "req-1" } as any,
    res,
    next,
  );
  return { res, next };
};

const statusOf = (res: any) => (res.status.mock.calls.length ? res.status.mock.calls[0][0] : null);
const bodyOf = (res: any) => (res.json.mock.calls.length ? res.json.mock.calls[0][0] : null);
const refusal = (res: any) => String(bodyOf(res)?.message ?? "");

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.audit_logs.create.mockResolvedValue({});
  completeOrders.mockReset();
  refundStateAtProvider.mockReset();
  disputeStateAtProvider.mockReset();
  db.chargeback_disputes.findFirst.mockReset();
  db.chargeback_disputes.findFirst.mockResolvedValue(null);
  db.chargeback_disputes.upsert.mockClear();
  db.chargeback_disputes.updateMany.mockClear();
  db.chargeback_disputes.updateMany.mockResolvedValue({ count: 1 });
  // No case rows unless a case says otherwise: one holder at most, which is the ordinary
  // shape of a row whose refund was queued by a case decision.
  db.order_cases.aggregateRaw.mockReset();
  db.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  db.order_cases.count.mockReset();
  db.order_cases.count.mockResolvedValue(0);
  syncSellerLedgerInTransaction.mockReset();
  syncSellerLedgerInTransaction.mockResolvedValue({ written: [], dropped: null, refusals: [] });
});

describe("closing a lost chargeback", () => {
  it("takes the stamp off and records what the bank took", async () => {
    const { res, next } = await call();

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(200);
    // Two writes now: the loss on the order, then the dispute's own status off it.
    expect(db.orders.updateMany.mock.calls[0][0].data.chargebackLostAt).toBeInstanceOf(Date);
    const write = db.orders.updateMany.mock.calls[0][0];
    expect(write.where).toEqual({
      id: ORDER_ID,
      // The value the read returned, so the write is a compare-and-set on the row
      // it decided about.
      status: "Paid",
      needsReconciliationAt: { not: null },
      // Row 1189: the stamp is matched by its kind, with the sentence as the fallback for
      // rows stamped before the kind existed. The arms are pinned one by one in
      // tests/unit/reconciliation-kind.spec.ts.
      OR: disputeStampWhere().OR,
    });
    expect(write.data.needsReconciliationAt).toBeNull();
    // The bank's figure, written by this update on purpose: the ledger writer prices the order's
    // debit FROM this column, so a row that reached the sync with nothing recorded would be debited
    // the whole earning. What the row keeps afterwards is the debit read back, not this.
    expect(write.data.chargebackLostMinor).toBe(48700);
    expect(write.data.chargebackLostAt).toBeInstanceOf(Date);
    expect(write.data.reconciliationClearedBy).toBe("admin-1");
    expect(write.data.reconciliationClearedReason).toBe("Stripe shows the dispute closed as lost");
    expect(write.data.reconciliationClearedAt).toBeInstanceOf(Date);
    // The response names the two figures so the operator can see what landed.
    expect(refusal(res)).toContain("487.00 EGP");
    // No refund was queued on this row, so nothing was cancelled and the receipt says
    // nothing was moved. The field that names a cancelled refund is absent, not zero.
    expect(refusal(res)).toContain("nothing was moved");
    expect(bodyOf(res).refundAbandoned).toBeUndefined();
  });

  // The receipt is the one screen an admin reads to decide the figures match, so the
  // numbers on it come from the shared formatter and nothing else: same spelling
  // ("12,345.67 EGP", not "EGP 12345.67"), same grouping. A local copy of the
  // formatter, or a hand-rolled toFixed, changes this string and reds here.
  it("prints the receipt figures the way the shared formatter prints them", async () => {
    const { res } = await call(
      { reason: "Stripe shows the dispute closed as lost", amountMinor: 1234567 },
      // The row records the figure the close read back, so this case's own figure is on the
      // fixture: a row that recorded nothing would make the sentence name a 0.00 loss.
      lostChargebackOrder({ total: 12345.67, chargebackLostMinor: 1234567 }),
    );

    expect(statusOf(res)).toBe(200);
    expect(refusal(res)).toBe(
      "The chargeback loss is recorded on the order: the bank took 12,345.67 EGP of the 12,345.67 EGP it charged. The order keeps its status, its stock and its refunded amount, nothing was moved, and it is no longer in the reconciliation queue.",
    );
    // The spelling the local copy used to print, so a copy that comes back is caught
    // on the figure itself rather than on a sentence that happens to change too.
    expect(refusal(res)).not.toContain("EGP 12345.67");
  });

  it("writes no status, no stock, no refunded amount and no refund state", async () => {
    await call();

    const data = db.orders.updateMany.mock.calls[0][0].data;
    expect(Object.keys(data).sort()).toEqual(
      [
        // The bank's figure is one of this update's keys again: the ledger writer caps the debit by
        // it, so it has to be on the row before the sync runs.
        "chargebackLostAt",
        "chargebackLostMinor",
        "needsReconciliationAt",
        "reconciliationClearedAt",
        "reconciliationClearedBy",
        "reconciliationClearedReason",
      ].sort(),
    );
    // Nothing completed, nothing asked of the provider, no money moved: this
    // action is a record and a clear, and the assertions say so rather than
    // trusting the shape of the data object alone.
    expect(completeOrders).not.toHaveBeenCalled();
    expect(refundStateAtProvider).not.toHaveBeenCalled();
  });

  it("refuses a stamp a chargeback did not write", async () => {
    // The paid-without-stock stamp: its way out is the clear action, which
    // re-checks the units. Closing it here would put a bank's figure on an order
    // no bank touched and would skip that check.
    const { res } = await call(undefined, lostChargebackOrder({ reconciliationReason: "Payment captured for an order whose stock is no longer held." }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("not written by a chargeback");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("accepts a row whose status is spelled in another case, and matches what it read", async () => {
    const { res } = await call(undefined, lostChargebackOrder({ status: "paid" }));

    expect(statusOf(res)).toBe(200);
    expect(db.orders.updateMany.mock.calls[0][0].where.status).toBe("paid");
  });

  it("refuses an order that is not Paid", async () => {
    const { res } = await call(undefined, lostChargebackOrder({ status: "pending_payment" }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("not Paid");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a refunded row whose stamp names no dispute, because there is no stated figure", async () => {
    // A refund that really moved, on a stamp that carries no dispute id: there is no provider figure
    // for this close to record beside it, and the figure it writes is the dispute's own rather than one
    // this order invents. The row it closes instead is the one that names its dispute - the multi-order
    // case in tests/integration/lost-chargeback-close-pending-refund.spec.ts. This case is the other
    // side of the same arm, and it used to pin a sentence that refused every refunded row; that
    // sentence is gone with the arm that made this one closable.
    const { res } = await call(undefined, lostChargebackOrder({
      refundedMinor: 10000,
      refundStatus: "refunded",
      // No figure on the row: that is what makes this close refuse it.
      chargebackLostMinor: null,
    }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("names no dispute");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("pins the refund figure the beside write prices from, so a refund landing in between matches nothing", async () => {
    // The figure this arm writes is the earning after the refund, and the earning is a function of
    // `refundedMinor`. `refunded` is deliberately not a state that holds a refund (orders.ts: a later
    // refund on the same payment still has to be recorded there), so a refund can be written onto this
    // row between the read outside the transaction and the claim inside it - and every other term of
    // the where would still match. Without the pin the write lands capped against the older, higher
    // earning: the row is still stamped, so the guard would have called that unchanged.
    // Both reads answer from this one record: the dispute's state, which the route checks before it
    // prices anything, and the provider's figure for it.
    db.chargeback_disputes.findFirst.mockResolvedValue({ state: "lost", providerAmountMinor: 60000 });
    db.orders.findMany.mockResolvedValue([{ id: ORDER_ID, total: 500, isDeleted: false }]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await call(
      undefined,
      lostChargebackOrder({
        total: 500,
        platformFeeMinor: 5000,
        platformFeeRecordedAt: new Date("2026-11-20T10:00:00Z"),
        refundStatus: "refunded",
        refundedMinor: 20000,
        // The version the snapshot is written at. A settlement appends a `refund_settled` movement and
        // rewrites the snapshot, which moves this and leaves the column and the status where they were,
        // so this is the term that carries the settled half of the price.
        stateVersion: 4,
        chargebackDisputeId: "dp_beside_1",
        // Not a row that already records a loss: this arm is the one that records it.
        chargebackLostMinor: null,
      }),
    );

    // The claim carries the figure the read saw, not only the row's identity, its status and the stamp.
    const where = db.orders.updateMany.mock.calls.at(-1)[0].where;
    expect(where.refundStatus).toBe("refunded");
    // Both terms the price reads, not just the committed figure: `netRevenueOf` floors the refund at
    // the row's own settled fold, and the fold is the snapshot plus the version it was written at.
    expect(JSON.stringify(where)).toContain('"refundedMinor":20000');
    expect(JSON.stringify(where)).toContain('"stateVersion":4');
    // And a claim that misses is the reload sentence, with nothing written beside it: the dispute record
    // the arm would mark lost and the event it would append are both inside this transaction.
    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("moved");
    expect(db.chargeback_disputes.upsert).not.toHaveBeenCalled();
    expect(db.order_events.create).not.toHaveBeenCalled();
  });

  it("closes an order whose refund is only a reservation", async () => {
    // The dead end: a case decision records its amount on the order as a reservation
    // before anything is paid, and the dispute handler leaves manual_pending alone.
    // Reading that figure as a refund that happened refused this close on the one row
    // it exists for, so the loss was never stamped and the case had no way out. The
    // case lane's lost arm releases the reservation once the loss is on the order.
    const order = lostChargebackOrder({ refundedMinor: 10000, refundStatus: "manual_pending" });
    const { res } = await call(undefined, order);

    expect(statusOf(res)).toBe(200);
    // Three writes now: the notice stamp off the entry into manual_pending, the loss on
    // the order, then the dispute's own status off it. The loss is found by what it
    // writes rather than by its position, so a write added ahead of it cannot silently
    // become the thing this asserts.
    const loss = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.chargebackLostAt instanceof Date);
    expect(loss).toBeDefined();
    expect(loss.data.chargebackLostAt).toBeInstanceOf(Date);
    // And the buyer is told, in the words the hand-settle path uses. This arm closes a refund they
    // were owed and sends nothing: the notice is the only thing that says so.
    // By receiver, for the reason the seller's case gives: this case means the buyer is told once,
    // and a count over every notification would break the next time the product tells anyone else.
    const toBuyer = db.notifications.create.mock.calls.filter(
      (call: any[]) => call[0]?.data?.receiverId === order.userId,
    );
    expect(toBuyer).toHaveLength(1);
    const notice = toBuyer[0][0].data;
    expect(notice.title).toBe(chargebackLossClosedBuyerCopy(10000).title);
    expect(notice.message).toBe(chargebackLossClosedBuyerCopy(10000, order.orderNumber).message);
    expect(notice.receiverId).toBe(order.userId);
  });

  it("names the order in the buyer's notice when the row carries a number", async () => {
    // A buyer with more than one order cannot tell which one a notice is about from a sentence that
    // says "this order". The number comes off the row this route already reads - a full-row read, so
    // there is no projection to widen - and the copy takes it as an argument.
    const order = lostChargebackOrder({
      refundedMinor: 10000,
      refundStatus: "manual_pending",
      orderNumber: "ORD-1042",
    });
    const { res } = await call(undefined, order);

    expect(statusOf(res)).toBe(200);
    const toBuyer = db.notifications.create.mock.calls.filter(
      (call: any[]) => call[0]?.data?.receiverId === order.userId,
    );
    expect(toBuyer).toHaveLength(1);
    const message = toBuyer[0][0].data.message;
    expect(message).toContain("order ORD-1042");
    expect(message).not.toContain("this order");
    expect(message).toBe(chargebackLossClosedBuyerCopy(10000, "ORD-1042").message);
  });

  it("keeps the sentence it had when the row carries no number", async () => {
    // A row written before the column existed answers null, and a row a fixture inserts straight
    // through prisma answers it too. The sentence must then be the one this copy has always
    // written, not one with a hole where the number goes.
    const order = lostChargebackOrder({ refundedMinor: 10000, refundStatus: "manual_pending" });
    const { res } = await call(undefined, order);

    expect(statusOf(res)).toBe(200);
    const toBuyer = db.notifications.create.mock.calls.filter(
      (call: any[]) => call[0]?.data?.receiverId === order.userId,
    );
    expect(toBuyer).toHaveLength(1);
    expect(toBuyer[0][0].data.message).toBe(
      "The bank returned part of your payment for this order directly, and we have closed the refund here without sending one. The rest is between you and your bank: nothing further will be sent from here.",
    );
  });

  it("answers 200 when the buyer's notice cannot be written, because the close already committed", async () => {
    // The difference between best effort and a claim of best effort. The close has committed by the
    // time the notice is attempted: the loss is on the order and the refund is nulled. An unwrapped
    // await would throw out of the route, and the classifier answers a write conflict - a sentence
    // saying the close wrote nothing - over a row where it wrote everything. So the notice is
    // swallowed with a warning and the caller still gets the receipt.
    db.notifications.create.mockRejectedValueOnce(new Error("notifications are down"));
    const order = lostChargebackOrder({ refundedMinor: 10000, refundStatus: "manual_pending" });

    const { res, next } = await call(undefined, order);

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(200);
    const loss = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.chargebackLostAt instanceof Date);
    expect(loss).toBeDefined();
  });

  it("releases the reservation it cancels, and the row keeps only money that moved", async () => {
    // The shape the ordering exists for: a case decision reserved 100.00 on the order and
    // recorded the settled base, so the close has a figure to release. With the release
    // after the close's own write, this arm read its own transaction's clear of the status,
    // found no holding state, and refused every one of these rows.
    const row: any = lostChargebackOrder({
      refundedMinor: 10000,
      refundStatus: "manual_pending",
      refundOwedMinor: 10000,
      refundSettledBaseMinor: 0,
      refundSettledMinor: null,
    });
    // This double applies a decrement, so the figure asserted below is the one the release
    // wrote rather than a fixture that never moved.
    db.orders.updateMany.mockImplementation(async ({ data }: any) => {
      for (const [key, value] of Object.entries(data ?? {})) {
        const step = value as any;
        if (step && typeof step === "object" && "decrement" in step) {
          row[key] = Math.max(0, Number(row[key] ?? 0) - Number(step.decrement));
          continue;
        }
        row[key] = value;
      }
      return { count: 1 };
    });

    const { res } = await call(undefined, row);

    expect(statusOf(res)).toBe(200);
    // Nothing settled here, so the recorded figure comes down to zero with the reservation.
    expect(row.refundedMinor).toBe(0);
    expect(row.refundStatus).toBeNull();
    // The release asked for a holding state, not for the value it read. It writes the floored
    // figure as an absolute number rather than a decrement, so the where has to pin both
    // numbers it was priced from - the committed figure and the settled marker.
    // The write is the chokepoint's now, so its claim is a list of conjuncts rather than one
    // object: the status clause and the marker pin are one level in, and the figure is the
    // `data` the writer hands to its own `updateMany`. This reads the list, so a release that
    // lost either clause still reds.
    const release = db.orders.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .find((args: any) => typeof args?.data?.refundedMinor === "number");
    expect(release).toBeDefined();
    expect(release.data.refundedMinor).toBe(0);
    const claim = Array.isArray(release.where.AND) ? release.where.AND : [release.where];
    // An absent marker is pinned as the two-arm OR every optional column filter uses, so the
    // release cannot floor against a marker written between the read and the write.
    expect(claim).toContainEqual({
      OR: [{ refundSettledMinor: null }, { refundSettledMinor: { isSet: false } }],
    });
    expect(claim).toContainEqual({
      refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] },
    });
    // And the figure it was priced from is still a conjunct of the same claim, not a comment.
    expect(claim).toContainEqual({ refundedMinor: 10000 });
  });

  it("keeps the committed figure at money that already moved", async () => {
    // A marker-only row: a provider settlement raised refundSettledMinor without raising
    // refundedMinor (orders.ts:2553-2582). A case decision then reserved 40.00 on it, and the
    // row records the marker that decision was priced from as its base. The release is priced
    // as owed minus what settled since the base, which here is the whole 40.00 - so without a
    // floor it takes the committed figure to zero while 100.00 has actually moved.
    const row: any = lostChargebackOrder({
      refundedMinor: 4000,
      refundStatus: "manual_pending",
      refundOwedMinor: 4000,
      refundSettledMinor: 10000,
      refundSettledBaseMinor: 10000,
    });
    db.orders.updateMany.mockImplementation(async ({ data }: any) => {
      for (const [key, value] of Object.entries(data ?? {})) {
        const step = value as any;
        if (step && typeof step === "object" && "decrement" in step) {
          row[key] = Math.max(0, Number(row[key] ?? 0) - Number(step.decrement));
          continue;
        }
        row[key] = value;
      }
      return { count: 1 };
    });

    const { res } = await call(undefined, row);

    expect(statusOf(res)).toBe(200);
    // The marker, not the marker minus the base and not zero: money that moved is not
    // releasable, which is the same floor the settle's own write carries.
    expect(row.refundedMinor).toBe(10000);
  });

  it("clears the hand-refund notice stamp when the close abandons a manual_pending refund", async () => {
    // Row 1102: the order says a refund is in the refund path. If nothing is live at the
    // provider, that refund is not owed - the bank already returned the buyer's money -
    // so the loss is the whole story and the queued refund is cancelled by this close.
    refundStateAtProvider.mockResolvedValue("none");
    const { res } = await call(
      undefined,
      lostChargebackOrder({
        refundStatus: "manual_pending",
        refundOwedMinor: 48700,
        // The hand-refund notice was stamped when the decision queued the payout. This
        // close ends that entry into manual_pending, so the stamp leaves with it.
        refundNotifiedAt: new Date("2026-12-01T09:00:00Z"),
      }),
    );

    expect(statusOf(res)).toBe(200);
    // The clear is its own write, first, guarded on the status it is leaving.
    const clear = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data && "refundNotifiedAt" in args.data);
    expect(clear).toBeDefined();
    expect(clear.where).toEqual({ id: ORDER_ID, refundStatus: "manual_pending" });
    expect(clear.data).toEqual({ refundNotifiedAt: null });
    const clearAt = db.orders.updateMany.mock.calls.findIndex((call: any[]) => call[0]?.data && "refundNotifiedAt" in call[0].data);
    const closedAt = db.orders.updateMany.mock.calls.findIndex((call: any[]) => call[0]?.data?.chargebackLostAt);
    expect(clearAt).toBeGreaterThanOrEqual(0);
    expect(clearAt).toBeLessThan(closedAt);
  });

  // Row 3449. The drive that found it was 100.00 queued against 50.00 lost: the arm below cancels
  // the whole queued refund and writes that nothing is owed, which is true only when the bank took
  // all of it. On a smaller loss the other 50.00 is still the buyer's, and that write leaves it owed
  // with nothing on the order recording it.
  it("refuses a loss smaller than the refund the order still owes, instead of cancelling all of it", async () => {
    refundStateAtProvider.mockResolvedValue("none");
    const { res, next } = await call(
      { reason: "Stripe shows the dispute closed as lost", amountMinor: 5000 },
      lostChargebackOrder({
        total: 100,
        refundStatus: "pending",
        refundOwedMinor: 10000,
        refundSettledMinor: 0,
        refundSettledBaseMinor: 0,
      }),
    );

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(409);
    // Both figures, and the remainder the write would have written away.
    expect(refusal(res)).toContain("took 50.00 EGP");
    expect(refusal(res)).toContain("owes the buyer 100.00 EGP");
    expect(refusal(res)).toContain("leave 50.00 EGP owed to the buyer");
    expect(refusal(res)).toContain("Nothing was changed");
    // And it sends a person to the control that now exists. The sentence used to end "no screen here
    // can do that yet: it needs a person who can" - true until the reduce route landed, and a lie
    // after it, which is why the wording moved with the route rather than staying as a note about a
    // gap that had been closed.
    expect(refusal(res)).toContain("this screen can do that");
    expect(refusal(res)).toContain("bring the refund down to the bank's figure");
    expect(refusal(res)).not.toContain("no screen here can do that yet");
    // The refusal branch was reached, and nothing was written: the assert on the notice is only worth
    // reading beside that, because a `not.toHaveBeenCalled()` on a path that never ran passes for the
    // wrong reason.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.notifications.create).not.toHaveBeenCalled();
    // Nothing written at all: no loss, no cancelled refund, no audit row.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
    expect(syncSellerLedgerInTransaction).not.toHaveBeenCalled();
  });

  it("asks the provider about a pending refund and closes when nothing is live, cancelling it", async () => {
    refundStateAtProvider.mockResolvedValue("none");
    const { res } = await call(
      undefined,
      lostChargebackOrder({ refundStatus: "pending", refundOwedMinor: 48700 }),
    );

    expect(statusOf(res)).toBe(200);
    expect(refundStateAtProvider).toHaveBeenCalledTimes(1);
    expect(refundStateAtProvider.mock.calls[0][0]).toMatchObject({
      id: ORDER_ID,
      paymentIntentId: "pi_1",
      total: 487,
    });
    const write = db.orders.updateMany.mock.calls[0][0];
    // The status it read is in the clause, so a refund that settled in between makes
    // this match nothing instead of being overwritten.
    expect(write.where.refundStatus).toBe("pending");
    expect(write.data.refundStatus).toBeNull();
    expect(write.data.refundOwedMinor).toBeNull();
    expect(write.data.refundNote).toContain("was not sent");
    // The audit row is the only record that a refund was ever expected here: the
    // order's own fields are cleared by the same commit.
    const row = db.audit_logs.create.mock.calls[0][0].data;
    expect(row.metadata).toMatchObject({
      providerAsked: true,
      moneyMoved: false,
      refundAbandoned: true,
      refundAbandonedMinor: 48700,
      refundAbandonedStatus: "pending",
    });
    // The seller's debit lands in the same commit as the loss.
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledWith(ORDER_ID, db);

    // The receipt, which on this path is the only thing the operator sees about a refund
    // that will never be sent: it names the refund and its amount, and it does not tell
    // them nothing was moved when a decision was reversed.
    const body = bodyOf(res);
    expect(body.message).toContain("cancelled and will not be sent");
    expect(body.message).toContain("487.00 EGP");
    expect(body.message).not.toContain("nothing was moved");
    // The same fact as a field, so a caller need not read the sentence.
    expect(body.refundAbandoned).toMatchObject({ amountMinor: 48700, status: "pending" });
  });

  it("closes when exactly one case is holding money, which is the refund this close cancels", async () => {
    refundStateAtProvider.mockResolvedValue("none");
    // The row's own case: one holder means the pooled figure is attributable to it, so the
    // guard does not refuse the ordinary shape.
    db.order_cases.aggregateRaw.mockImplementation(
      caseRowsAggregateRaw([{ id: "case-1", orderId: ORDER_ID, status: "decided", refundStatus: "pending" }])
    );
    const { res } = await call(
      undefined,
      lostChargebackOrder({ refundStatus: "pending", refundOwedMinor: 48700 }),
    );

    expect(statusOf(res)).toBe(200);
    // The store above is this order's one holding case; a reader that asked any other
    // question would find nothing and refuse instead of closing.
    // Three: the close's own conditional write, the write that records the figure read back from
    // the ledger (this row names no dispute, so the figure comes from the order's own debit), then
    // the projection write the event append makes on the row it just closed. All in one transaction.
    expect(db.orders.updateMany).toHaveBeenCalledTimes(3);
    expect(db.orders.updateMany.mock.calls[1][0].where).toEqual({ id: ORDER_ID, needsReconciliationAt: null });
    expect(db.orders.updateMany.mock.calls[2][0].where).toEqual({ id: ORDER_ID, needsReconciliationAt: null });
  });

  it("records no loss when the ledger owes no debit, and says so instead of naming who carried it", async () => {
    // The other half of the same fact. This row names no dispute, so the figure can only come from
    // the order's own chargeback debit - and the planner writes none for an order the platform did
    // not collect. The close's own update put the bank's figure on the column as the cap's input;
    // leaving it there records a loss the shop's wallet never gave up, and the receipt then named
    // the platform as carrying a difference nobody recorded. Both are gone: the column is cleared
    // from the read, the response reports 0.00, and the sentence says where the money was.
    syncSellerLedgerInTransaction.mockResolvedValue({
      written: [],
      dropped: null,
      refusals: [],
      earningWhy: "destination-charge",
    });

    // The row as the clear leaves it: no figure, because the wallet gave up none.
    const { res } = await call(undefined, lostChargebackOrder({ chargebackLostMinor: null }));

    expect(statusOf(res)).toBe(200);
    const body = res.json.mock.calls[0][0];
    expect(body.order.chargebackLostMinor).toBe(0);
    // The bank's figure is still a fact about the bank, under its own name.
    expect(body.chargebackLossMinor).toBe(48700);
    expect(body.message).toContain("The chargeback loss is not recorded on the order:");
    expect(body.message).toContain("the money never entered the platform's wallet");
    expect(body.message).not.toContain("The platform carries the other");
    // And the row itself holds nothing: the column the queue, the seller's card and the revenue
    // readers consult does not carry a figure the wallet never gave up.
    expect(db.orders.updateMany.mock.calls.map((c: any[]) => c[0]?.data ?? {})).toContainEqual({
      chargebackLostMinor: null,
    });
  });

  it("refuses while a second case on the order is still open, with no reservation on it", async () => {
    refundStateAtProvider.mockResolvedValue("none");
    // The status arm: an open case with no refund status is still holding the order, and the
    // pooled figure cannot be attributed while it is. Every other fixture here carries a
    // reservation, so this is the shape that pins the arm.
    db.order_cases.aggregateRaw.mockImplementation(
      caseRowsAggregateRaw([
        { id: "case-1", orderId: ORDER_ID, status: "decided", refundStatus: "pending" },
        { id: "case-2", orderId: ORDER_ID, status: "open" },
      ])
    );
    const { res } = await call(
      undefined,
      lostChargebackOrder({ refundStatus: "pending", refundOwedMinor: 48700 }),
    );

    expect(statusOf(res)).toBe(409);
    expect(bodyOf(res).message).toContain("more than one case");
  });

  it("refuses to assign the pooled figure while a second case is still holding money", async () => {
    refundStateAtProvider.mockResolvedValue("none");
    // Two cases holding a reservation in one order-level figure: one is this row's queued
    // refund, the other belongs to a case this close knows nothing about, and assigning from
    // the marker would take that case's money with it.
    db.order_cases.aggregateRaw.mockImplementation(
      caseRowsAggregateRaw([
        { id: "case-1", orderId: ORDER_ID, status: "decided", refundStatus: "pending" },
        { id: "case-2", orderId: ORDER_ID, status: "closed", refundStatus: "manual_pending" },
      ])
    );
    const { res } = await call(
      undefined,
      lostChargebackOrder({ refundStatus: "pending", refundOwedMinor: 48700 }),
    );

    expect(statusOf(res)).toBe(409);
    expect(bodyOf(res).message).toContain("more than one case");
    // The count asks for a case that is open OR still holding a reserved refund, so a closed
    // case with a reservation counts and the sentence cannot say "open". This is the only
    // assertion on this route's refusal: before it, nothing stood on the narrowness.
    expect(bodyOf(res).message).toMatch(/a closed case with a reservation counts/i);
    expect(bodyOf(res).message).not.toMatch(/more than one case open/i);
    // Nothing was written, so a person can settle the other case and come back: no loss, no
    // audit row, no seller debit, and the refund still on the order.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.audit_logs.create).not.toHaveBeenCalled();
    expect(syncSellerLedgerInTransaction).not.toHaveBeenCalled();
  });

  it("closes a manual_pending row without asking the provider, so the re-arm and the refusal cannot both run", async () => {
    refundStateAtProvider.mockResolvedValue("none");
    db.order_cases.count.mockResolvedValue(2);
    // The shape that would make "Nothing was written" false: a manual_pending row has a
    // hand-refund notice stamp this close re-arms on the way in, and the refusal returns
    // from the transaction callback normally, so the re-arm would commit. It cannot happen,
    // and this is why: the provider is asked only on "pending" and "manual", the abandoned
    // arm - the only caller of the holding-cases guard - exists only behind that answer, and
    // the re-arm runs on manual_pending alone. The two are mutually exclusive, so the count
    // is never reached on a row that has a stamp to clear. The guard sits at the top of the
    // transaction anyway, so the sentence stays true if either rule changes.
    const { res } = await call(
      undefined,
      lostChargebackOrder({ refundStatus: "manual_pending", refundOwedMinor: 48700 }),
    );

    expect(statusOf(res)).toBe(200);
    expect(refundStateAtProvider).not.toHaveBeenCalled();
    expect(db.order_cases.count).not.toHaveBeenCalled();
  });

  it("refuses while the provider still shows the refund moving", async () => {
    refundStateAtProvider.mockResolvedValue("inflight");
    const { res } = await call(undefined, lostChargebackOrder({ refundStatus: "pending" }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("still in flight");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the provider shows the refund went through, and names the double payment", async () => {
    refundStateAtProvider.mockResolvedValue("succeeded");
    const { res } = await call(undefined, lostChargebackOrder({ refundStatus: "pending" }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("twice");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the provider cannot be read", async () => {
    refundStateAtProvider.mockResolvedValue("unknown");
    const { res } = await call(undefined, lostChargebackOrder({ refundStatus: "pending" }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("could not be read");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("asks the provider only on a row whose refund is in the path", async () => {
    await call(undefined, lostChargebackOrder({ refundStatus: "disputed" }));

    expect(refundStateAtProvider).not.toHaveBeenCalled();
    // The debit is asked for on every close: a row that never carried "disputed" has
    // nothing else that would have written it.
    expect(syncSellerLedgerInTransaction).toHaveBeenCalledTimes(1);
  });

  it("takes the dispute's own status off the order it closes", async () => {
    // This close cleared the stamp and wrote no refundStatus, so the order kept
    // "disputed" and the case route went on refusing with "record what the bank
    // decided on the reconciliation queue first" over a queue row that was gone.
    const { res } = await call(undefined, lostChargebackOrder({ refundStatus: "disputed" }));

    expect(statusOf(res)).toBe(200);
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ID, refundStatus: "disputed" },
      data: { refundStatus: null      },
    });
  });

  it("clears the disputed refund status from the order when the loss close succeeds", async () => {
    // The first write records the lost chargeback and clears the reconciliation stamp.
    // The second, conditional write removes only the dispute handler's `disputed`
    // marker. Preserve the order document here so the assertion checks the resulting
    // state, not just that an updateMany call was shaped to request a clear.
    const persistedOrder = lostChargebackOrder({ refundStatus: "disputed" });
    // The row's own chargeback debit, which the close reads back as the figure it records. Without
    // it the wallet gave up nothing and the close clears the column instead - the state that has its
    // own case below.
    db.ledger_entries.findFirst.mockResolvedValue({ amountMinor: 48700, direction: "debit" });
    db.orders.findUnique.mockResolvedValue(persistedOrder);
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (where.refundStatus && persistedOrder.refundStatus !== where.refundStatus) {
        return { count: 0 };
      }
      if (where.needsReconciliationAt && !persistedOrder.needsReconciliationAt) {
        return { count: 0 };
      }
      Object.assign(persistedOrder, data);
      return { count: 1 };
    });

    const { res } = await call(undefined, persistedOrder);

    expect(statusOf(res)).toBe(200);
    expect(persistedOrder).toMatchObject({
      status: "Paid",
      needsReconciliationAt: null,
      refundStatus: null,
      chargebackLostMinor: 48700,
    });
  });

  it("asks the provider about a manual refund, and refuses when it shows the money moved", async () => {
    // "manual" is also what the sweep writes over a pending refund it could not
    // confirm, so the row may be a refund whose status was lost rather than a
    // reservation. Closing it as a loss would leave the buyer holding the provider's
    // refund and the bank's reversal, and the order reading as less refunded than the
    // money that moved. Which of the two this row is cannot be read off the order, so
    // the close asks the one place that knows.
    refundStateAtProvider.mockResolvedValue("succeeded");
    const { res } = await call(undefined, lostChargebackOrder({ refundStatus: "manual", refundedMinor: 10000 }));

    expect(statusOf(res)).toBe(409);
    expect(refundStateAtProvider).toHaveBeenCalledTimes(1);
    expect(refusal(res)).toContain("the buyer has the money twice");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("records the loss on a manual refund the provider never paid, cancelling it", async () => {
    // The other answer: nothing is live, so the manual refund was a reservation the
    // person would otherwise be asked to send. The bank already returned the buyer's
    // money, so it is not owed - and the row leaves the queue with the loss recorded
    // rather than sitting behind a sentence a person cannot act on.
    refundStateAtProvider.mockResolvedValue("none");
    const { res } = await call(undefined, lostChargebackOrder({ refundStatus: "manual", refundOwedMinor: 48700 }));

    expect(statusOf(res)).toBe(200);
    const write = db.orders.updateMany.mock.calls[0][0];
    expect(write.where.refundStatus).toBe("manual");
    expect(write.data.refundStatus).toBeNull();
    // The bank's figure, written by this update on purpose: the ledger writer prices the order's
    // debit FROM this column, so a row that reached the sync with nothing recorded would be debited
    // the whole earning. What the row keeps afterwards is the debit read back, not this.
    expect(write.data.chargebackLostMinor).toBe(48700);
  });

  it("answers the moved-on 409, and rolls the whole close back, when the disputed status cannot be cleared", async () => {
    // The loss and the status write are one commit: if the status cannot be cleared the loss must
    // not stand either, or the order reads "disputed" with a loss on it. The throw is what rolls the
    // transaction back. What changed is the answer: the clear is scoped to `refundStatus: "disputed"`,
    // so a miss means the refund status moved off it - the row moving, which the marker names - and
    // the person gets a sentence to act on instead of a 500.
    db.orders.findUnique.mockResolvedValue(lostChargebackOrder({ refundStatus: "disputed" }));
    db.orders.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const { res, next } = await call();

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("no longer matches the reconciliation row");
    expect(next).not.toHaveBeenCalled();
    // Rolled back: the writes after the miss never ran.
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("refuses an order that is not stamped", async () => {
    const { res } = await call(undefined, lostChargebackOrder({ needsReconciliationAt: null }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("not waiting for reconciliation");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an amount it cannot read, and never guesses the total", async () => {
    for (const amountMinor of [undefined, null, 0, -48700, 12.5, "abc", "", "48,700"]) {
      const { res } = await call({ reason: "Stripe shows the dispute closed as lost", amountMinor });
      expect(statusOf(res)).toBe(400);
      expect(refusal(res)).toContain("amount the bank took is required");
    }
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("accepts a string of digits, because that is what a form posts", async () => {
    const { res } = await call({ reason: "Stripe shows the dispute closed as lost", amountMinor: "48700" });

    expect(statusOf(res)).toBe(200);
    // The bank's figure, written by this update on purpose: the ledger writer prices the order's
    // debit FROM this column, so a row that reached the sync with nothing recorded would be debited
    // the whole earning. What the row keeps afterwards is the debit read back, not this.
    expect(db.orders.updateMany.mock.calls[0][0].data.chargebackLostMinor).toBe(48700);
  });

  it("refuses an amount larger than the order charged", async () => {
    const { res } = await call({ reason: "Stripe shows the dispute closed as lost", amountMinor: 60000 });

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("more than this order charged");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an order that records no total", async () => {
    const { res } = await call(undefined, lostChargebackOrder({ total: 0 }));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("records no total");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("tells the caller to reload when the write matches nothing", async () => {
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await call();

    expect(statusOf(res)).toBe(409);
    // The whole sentence, because the terms in it are the guard: a miss can mean the status,
    // the stamp or the refund moved, so it names all three and claims only what a miss proves.
    expect(refusal(res)).toBe(
      "This order no longer matches the reconciliation row this close read: its status, its stamp or the refund it records moved since it was read, so nothing on the order was changed - the loss was not recorded, the refund it would have cancelled was left alone and the hand-refund notice was not cleared. Reload the queue before acting again.",
    );
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("reports the loss the row records, and names the bank's figure beside it", async () => {
    // The measurement the row was filed on: the bank took 340.00, the shop had earned 306.00 on
    // the order, and the ledger's debit is capped at the earning. The response used to echo the
    // request, so a person read 340.00 in two places while the order kept 306.00 - a receipt that
    // is true about the input and false about the system.
    const preClose = lostChargebackOrder({ total: 340, chargebackLostMinor: null });
    db.orders.findUnique.mockImplementation(async (args: any) =>
      args?.select?.chargebackLostMinor ? { chargebackLostMinor: 30600 } : preClose,
    );
    (db.ledger_entries.findFirst as jest.Mock).mockResolvedValue({ amountMinor: 30600, direction: "debit" });

    const res = makeRes();
    const next = jest.fn();
    await closeLostChargeback(
      {
        params: { orderId: ORDER_ID },
        body: { reason: "Stripe shows the dispute closed as lost", amountMinor: 34000 },
        user: { id: "admin-1", role: "admin" },
        requestId: "req-1",
      } as any,
      res,
      next,
    );

    const body = res.json.mock.calls[0][0];
    // The order's figure is the row's, and the bank's travels under its own name.
    expect(body.order.chargebackLostMinor).toBe(30600);
    expect(body.chargebackLossMinor).toBe(34000);
    // The sentence names both and says who carries the difference.
    expect(body.message).toContain("the bank took 340.00 EGP of the 340.00 EGP it charged");
    expect(body.message).toContain("306.00 EGP of it is recorded as the shop's loss");
    expect(body.message).toContain("The platform carries the other 34.00 EGP");
    // The log is the record, so it carries both figures too.
    const audit = db.audit_logs.create.mock.calls[0][0].data;
    expect(audit.metadata).toMatchObject({
      chargebackLostMinor: 30600,
      chargebackLossMinor: 34000,
    });
  });

  it("writes an audit row that carries the amount and says no money moved", async () => {
    await call();

    expect(db.audit_logs.create).toHaveBeenCalledTimes(1);
    const row = db.audit_logs.create.mock.calls[0][0].data;
    expect(row.action).toBe("order.reconciliation_chargeback_lost");
    expect(row.targetId).toBe(ORDER_ID);
    expect(row.actorId).toBe("admin-1");
    expect(row.metadata).toMatchObject({
      chargebackLostMinor: 48700,
      totalMinor: 48700,
      providerAsked: false,
      moneyMoved: false,
      completed: false,
      refunded: false,
    });
  });

  it("refuses a reason shorter than five characters", async () => {
    const { res } = await call({ reason: "lost", amountMinor: 48700 });

    expect(statusOf(res)).toBe(400);
    expect(db.orders.findUnique).not.toHaveBeenCalled();
  });

  it("refuses a caller who is not an admin", async () => {
    const { res } = await call(undefined, lostChargebackOrder(), { id: "seller-1", role: "seller" });

    expect(statusOf(res)).toBe(403);
    expect(db.orders.findUnique).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("answers 404 for an order that is gone", async () => {
    const { res, next } = await call(undefined, null);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});

// The redelivery hole: a second charge.dispute.closed runs the dispute handler's own
// stamp write again. The close leaves needsReconciliationAt as an explicit null, and
// unset() matches explicit null as well as absent - that is what it is for - so a
// closed row and a never-stamped row look identical to the stamp filter unless the
// close leaves something the filter can see. chargebackLostAt is that something.
//
// The matcher below is Mongo's semantics for the two clause shapes the filter uses:
// { field: null } matches an explicit null only, and { field: { isSet: false } }
// matches an absent field only. Both arms are what unset() is made of.
const matchesWhere = (where: any, doc: Record<string, any>): boolean => {
  for (const [key, value] of Object.entries(where)) {
    if (key === "AND") {
      if (!(value as any[]).every((clause) => matchesWhere(clause, doc))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(value as any[]).some((clause) => matchesWhere(clause, doc))) return false;
      continue;
    }
    if (value === null) {
      if (doc[key] !== null) return false;
      continue;
    }
    if (
      value &&
      typeof value === "object" &&
      ("isSet" in (value as any) || "not" in (value as any))
    ) {
      const filter = value as any;
      // Prisma on Mongo: isSet false matches null or absent, and not is an inequality
      // that an absent field satisfies - which is why the identity arm carries both.
      if ("isSet" in filter) {
        const isSet = doc[key] !== undefined && doc[key] !== null;
        if (filter.isSet !== isSet) return false;
      }
      if ("not" in filter && doc[key] === filter.not) return false;
      continue;
    }
    if (doc[key] !== value) return false;
  }
  return true;
};

describe("a second chargeback on a payment that already lost one", () => {
  // The loss record had no identity, so the stamp could not tell a re-delivered
  // event from a second, distinct dispute: it refused both. The record now carries
  // the dispute it belongs to, and the stamp reads it.
  const closedFor = (disputeId: string | null) => ({
    ...lostChargebackOrder(),
    needsReconciliationAt: null,
    chargebackLostMinor: 20_000,
    chargebackLostAt: new Date("2026-12-06T09:00:00.000Z"),
    ...(disputeId ? { chargebackDisputeId: disputeId } : {}),
  });

  it("stamps a distinct second dispute, which used to match no order at all", () => {
    // The row this row is about: the bank took money again on the same payment, and
    // the queue never saw it.
    expect(matchesWhere(chargebackLossStampWhere("pi_1", "dp_2"), closedFor("dp_1"))).toBe(true);
  });

  it("stamps nothing when the same dispute is delivered again", () => {
    // This re-delivery case proves the already-recorded dispute is refused. The
    // "stamps a distinct second dispute" case above pins the identity match itself.
    expect(matchesWhere(chargebackLossStampWhere("pi_1", "dp_1"), closedFor("dp_1"))).toBe(false);
  });

  it("leaves a loss recorded before the identity existed alone", () => {
    // No backfill: a row stamped without an id is read as already recorded rather
    // than re-stamped, because reopening a closed order on a guess is the worse
    // error of the two.
    expect(matchesWhere(chargebackLossStampWhere("pi_1", "dp_2"), closedFor(null))).toBe(false);
  });

  it("still stamps an order that carries no loss at all", () => {
    const { needsReconciliationAt: _unstamped, ...fresh } = lostChargebackOrder();
    expect(matchesWhere(chargebackLossStampWhere("pi_1", "dp_1"), fresh)).toBe(true);
  });
});

describe("a chargeback loss that is delivered twice", () => {
  it("cannot be stamped again once the close has recorded what the bank took", () => {
    const closed = {
      ...lostChargebackOrder(),
      // What the close leaves: the stamp cleared to an explicit null, and its own
      // figure and timestamp written on the order.
      needsReconciliationAt: null,
      chargebackLostMinor: 20_000,
      chargebackLostAt: new Date("2026-12-06T09:00:00.000Z"),
    };

    expect(matchesWhere(chargebackLossStampWhere("pi_1"), closed)).toBe(false);
    expect(closed.chargebackLostMinor).toBe(20_000);
  });

  it("comes back to the queue once the dispute is won, so a later chargeback is not lost", () => {
    // The marker is permanent unless a win clears it. Measured: after the won event clears
    // the stamp by reason, a second, distinct chargeback on the same payment matched zero
    // rows - it never reached the admin whose job is to close it - while the order still
    // carried the earlier loss's figure. So the win clears the loss record too, and the
    // audit row the close wrote is where that earlier loss is remembered.
    const closed = {
      ...lostChargebackOrder(),
      needsReconciliationAt: null,
      chargebackLostMinor: 20_000,
      chargebackLostAt: new Date("2026-12-06T09:00:00.000Z"),
    };
    // `chargebackWinClearData` clears the stamp and nothing else now: the loss columns and the
    // dispute identity are the per-order arm's, which pulls this dispute's id and recomputes the
    // figure (row 2054). So a won row is the stamp cleared *and* the loss cleared, and this fixture
    // has to say both rather than borrow the helper for a job it no longer does.
    const won = {
      ...closed,
      ...chargebackWinClearData(),
      chargebackLostMinor: null,
      chargebackLostAt: null,
      chargebackDisputeId: null,
    };

    expect(won.chargebackLostMinor).toBeNull();
    expect(matchesWhere(chargebackLossStampWhere("pi_1"), won)).toBe(true);
  });

  it("still stamps an order the close has not touched", () => {
    // The arm that would make the fix useless if it were wrong: a lost chargeback
    // arriving for the first time must reach the queue.
    const { needsReconciliationAt: _unstamped, ...fresh } = lostChargebackOrder();
    expect(matchesWhere(chargebackLossStampWhere("pi_1"), fresh)).toBe(true);
    // And an order of another payment is not this event's, as before.
    expect(matchesWhere(chargebackLossStampWhere("pi_2"), fresh)).toBe(false);
  });
});

// Row 1281. A loss is a fact about a dispute the bank has decided, and nothing on the
// order says whether it has: the stamp means "a dispute touched this payment", not "the
// dispute is over". Recording a loss on a live dispute writes off money the bank may hand
// back, and the seller's card stops counting it as at risk.
describe("a loss is recorded only on a dispute the bank decided", () => {
  const stampedWith = (disputeId: string) =>
    lostChargebackOrder({ chargebackDisputeId: disputeId });

  it("refuses while the dispute is still open at the provider", async () => {
    db.chargeback_disputes.findFirst.mockResolvedValue({ state: "open" });
    disputeStateAtProvider.mockResolvedValue("open");

    const { res, next } = await call(undefined, stampedWith("dp_A"));

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("has not decided this dispute yet");
    expect(refusal(res)).toContain("dp_A");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the dispute was won, because nothing was taken", async () => {
    db.chargeback_disputes.findFirst.mockResolvedValue({ state: "open" });
    disputeStateAtProvider.mockResolvedValue("won");

    const { res } = await call(undefined, stampedWith("dp_A"));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("in the shop's favour");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the provider cannot be read rather than guessing either way", async () => {
    db.chargeback_disputes.findFirst.mockResolvedValue({ state: "open" });
    disputeStateAtProvider.mockResolvedValue("unreadable");

    const { res } = await call(undefined, stampedWith("dp_A"));

    expect(statusOf(res)).toBe(409);
    expect(refusal(res)).toContain("could not be established");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("records the loss when the provider says the bank kept the money", async () => {
    // The closed event never arrived: the record is behind the truth, and the provider
    // is the only thing that can say so. Refusing on the record alone would leave this
    // row closable by nothing.
    db.chargeback_disputes.findFirst.mockResolvedValue({ state: "open" });
    disputeStateAtProvider.mockResolvedValue("lost");
    // The debit the seller sync writes for this dispute, which the roll-up now sums AFTER that
    // sync: without it the roll-up answers `missing-ledger-row` and the close refuses, which is
    // the guard this fixture has to satisfy.
    db.ledger_entries.findMany.mockResolvedValue([
      { idempotencyKey: chargebackDisputeKeyOf(ORDER_ID, "dp_A"), amountMinor: 48700, direction: "debit" },
    ]);

    const { res } = await call(undefined, stampedWith("dp_A"));

    expect(statusOf(res)).toBe(200);
    expect(db.chargeback_disputes.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderId_disputeId: { orderId: ORDER_ID, disputeId: "dp_A" } },
        update: expect.objectContaining({ state: "lost" }),
      }),
    );
    expect(db.orders.updateMany).toHaveBeenCalled();
  });

  it("asks the provider nothing when the record already says the dispute was lost", async () => {
    db.chargeback_disputes.findFirst.mockResolvedValue({ state: "lost" });
    // The debit the sync writes, which the roll-up sums after it runs.
    db.ledger_entries.findMany.mockResolvedValue([
      { idempotencyKey: chargebackDisputeKeyOf(ORDER_ID, "dp_A"), amountMinor: 48700, direction: "debit" },
    ]);

    const { res } = await call(undefined, stampedWith("dp_A"));

    expect(statusOf(res)).toBe(200);
    expect(disputeStateAtProvider).not.toHaveBeenCalled();
    // The loss is written onto the dispute it belongs to, in the same transaction.
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledWith({
      where: { orderId: ORDER_ID, disputeId: "dp_A" },
      data: expect.objectContaining({ lostMinor: 48700, recordedBy: "admin-1" }),
    });
  });
});

describe("a malformed order id", () => {
  it("is refused with the guard's own 404 before the order is read", async () => {
    const res = makeRes();
    const next = jest.fn();
    await closeLostChargeback(
      {
        params: { orderId: "nope" },
        body: { reason: "Stripe shows the dispute closed as lost", amountMinor: 48700 },
        user: { id: "admin-1", role: "admin" },
        requestId: "req-1",
      } as any,
      res,
      next,
    );

    expect(next).toHaveBeenCalledTimes(1);
    const error: any = next.mock.calls[0][0];
    expect(error.statusCode).toBe(404);
    expect(error.message).toMatch(/Invalid order ID format/);
    expect(db.orders.findUnique).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});
