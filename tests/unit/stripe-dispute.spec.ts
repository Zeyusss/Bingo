import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";
import { foldLogState } from "@packages/utils/order-state";
// A chargeback used to be acknowledged and forgotten: the shipping guard only
// looks at refundStatus, so the goods shipped while the money was pulled back.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), hget: jest.fn(), hset: jest.fn(), eval: jest.fn() },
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
  // Exposed so a case can put the row back where it starts: the writer refuses a reply that is not
  // the number its own read computed, and this store outlives every case in the file.
  __orderVersions: orderVersions,
  default: {
    orders: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      // The event writer reads the row before it claims it, to fold its state snapshot.
      // The row follows its own writes: the writer refuses a reply that is not the number its own
      // read computed, and a row double pinned at 1 answers the same number on a second write.
      findUnique: jest.fn(async (args: any) => ({
        stateVersion: orderVersions.get(String(args?.where?.id ?? "order")) ?? 1,
        stateProjection: null,
      })),
    },
    // The dispute open is a fact on the order's own log now, so the double needs the model
    // the writer reaches for: without it the writer throws by name rather than the case
    // passing on a mock that agrees with itself.
    $runCommandRaw: jest.fn(async (command: any) => versionMove(command)),
    order_events: {
      // The log, for the writer's fallback: a row past version 0 whose snapshot
      // this build cannot read folds its events rather than starting from the identity.
      findMany: jest.fn(async () => []),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
    // Rows 1434 and 1437: the dispute itself is recorded per order before the wallet is
    // synced, and both of the ledger's chargeback arms are planned from that record.
    chargeback_disputes: {
      upsert: jest.fn().mockResolvedValue({}),
      // The closed arm reads what the row already says before it writes over it.
      findMany: jest.fn().mockResolvedValue([]),
      // Row 1523: the decision is a conditional write carrying the state the read saw, and a
      // row that does not exist yet is created, whose unique key is the same claim.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    // Row 1636: the reinstatement arm re-opens the session's refund obligation, which reads
    // the cases opened on the eligible orders and claims the obligation row. Both are on the
    // double so the arm can run rather than fail into its catch and record a missed re-open.
    $transaction: jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(db))),
    order_cases: { aggregateRaw: caseRowsAggregateRaw([]) },
    refund_obligations: { updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
    // Row 1455: the reinstatement notice is built from what the wallet holds, so the
    // handler reads these rows back before it says the debit was reversed.
    ledger_entries: { findMany: jest.fn() },
  },
  };
});
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));
// The seller's wallet is the third thing a contradicting closed event must not touch.
// Every other export of the writer stays real; only the sync is a spy.
// Row 1636: the re-open claims the obligation row and then hands it to the drain. The drain
// has its own spec; what these cases are about is whether the arm runs and what it writes, so
// only the drain is a spy and the eligibility predicate beside it stays real.
jest.mock("../../apps/order-service/src/utils/refund-obligations", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/refund-obligations"),
  drainRefundObligationBySession: jest.fn(async () => ({ outcome: "queued" })),
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write"),
  syncSellerLedgerQuietly: jest.fn(),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ dropped: null })),
}));

// The re-price that puts a case's released hand refund back has its own spec, where the
// transaction is real enough to apply the increment. What these cases are about is that the
// reinstatement arm reaches it, with the payment's orders rather than the cleared ones: on
// this shape the cleared list is empty, so a call wired to it would never run.
jest.mock("../../apps/order-service/src/utils/case-refund-reinstated", () => ({
  // The real module, with only the arm doubled: the set that decides which refusals are
  // queued for a person is a decision this spec asserts on, and a factory that answered
  // with the arm alone left it undefined, so every refusal was dropped by a caught
  // TypeError that read in the log as the queue being down.
  ...jest.requireActual("../../apps/order-service/src/utils/case-refund-reinstated"),
  repriceCaseRefundForReinstatedLoss: jest.fn(async () => ({ repriced: [], skipped: [] })),
  // The other shape the same event hands back. Doubled for the same reason: this spec is about
  // the clear route reaching both arms with the payment's orders, and the arm's own work is
  // pinned in case-refund-reinstated.spec.ts.
  restoreCaseRefundClosedByChargeback: jest.fn(async () => ({ repriced: [], skipped: [] })),
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { stripe, logger } from "../../apps/order-service/src/controllers/order/shared";
import { syncSellerLedgerQuietly } from "../../apps/order-service/src/utils/seller-ledger-write";
import { repriceCaseRefundForReinstatedLoss } from "../../apps/order-service/src/utils/case-refund-reinstated";
import { restoreCaseRefundClosedByChargeback } from "../../apps/order-service/src/utils/case-refund-reinstated";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";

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

const run = async (type: string, dispute: Record<string, any>, eventId = "evt_d1") => {
  webhooks.constructEvent.mockReturnValue({
    id: eventId,
    type,
    data: { object: dispute },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  // `next` is what a handler that threw calls instead of answering, so a case about the
  // failure path needs it as much as the response.
  return { res, next };
};

const order = {
  id: "o1",
  total: 250,
  status: "Paid",
  refundStatus: null,
  shop: { sellerId: "seller-1" },
};

const versionsOf = () => (require("@packages/libs/prisma") as any).__orderVersions as Map<string, number>;

beforeEach(() => {
  resetRawCommandDoubles();
  versionsOf().clear();
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.orders.findMany.mockResolvedValue([order]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // The event writer's courtesy read, back to the module mock's own default. clearAllMocks
  // keeps implementations, so a case that says "this fact is already on the log" would
  // otherwise hand that answer to every case after it - and a close that reads its own
  // event as already recorded claims nothing.
  db.order_events.findUnique.mockResolvedValue(null);
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  // No dispute record yet, unless a case says what the row already holds. Set here rather
  // than in the module mock: clearAllMocks drops the calls but not the implementation, so
  // a case that returned rows would otherwise hand them to every case after it.
  db.chargeback_disputes.findMany.mockResolvedValue([]);
  // Row 1455 (#1286): the reinstatement notice is built from what the wallet holds, so the
  // handler reads those rows back. Kept beside the row-1523 defaults below rather than
  // replacing them: the two changes add different doubles to the same setup.
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.chargeback_disputes.findFirst.mockResolvedValue(null);
  db.chargeback_disputes.create.mockResolvedValue({});
  // The claim's conditional write matches the one row it names, which is what the store
  // answers when nothing moved in between; a write that names no order is not the claim and
  // matches nothing here.
  db.chargeback_disputes.updateMany.mockImplementation(async (args: any) => ({
    count: args?.where?.orderId ? 1 : 0,
  }));
  // The obligation claim matches the drained row it names. A case that wants the claim to
  // miss answers zero itself.
  db.refund_obligations.updateMany.mockResolvedValue({ count: 1 });
  // The two reinstatement arms are doubled for the wiring cases, and one case below puts the REAL
  // one back so the handler can be driven end to end. `clearAllMocks` drops the calls and keeps the
  // implementations, so without this the real arm outlives that case and every case after it runs
  // against the module - green only because none of them calls it. Restored here, beside the event
  // writer's and the dispute reads' defaults, because that is where this file resets what a case
  // changed.
  (repriceCaseRefundForReinstatedLoss as jest.Mock).mockImplementation(async () => ({ repriced: [], skipped: [] }));
  (restoreCaseRefundClosedByChargeback as jest.Mock).mockImplementation(async () => ({ repriced: [], skipped: [] }));
});

// An order already refunded on this payment keeps that state, and so does one
// whose refund is still owed, or one a case lane has decided ("manual_pending",
// which its settle route needs to still find): a dispute must not overwrite a
// refund that has not happened yet, or the buyer never gets paid back. Null and
// absent are accepted too: Prisma on Mongo does not match `not`/`notIn` against
// an absent field.
const NOT_REFUNDED_OR_OWED = {
  OR: [
    { refundStatus: { notIn: ["refunded", "pending", "manual", "manual_pending", "unverified"] } },
    { refundStatus: { isSet: false } },
  ],
};

// Two writes now: the reconciliation stamp on every order of the payment, and the
// "disputed" state only where there is no refund state to keep. The cases about
// the refund state read the second one; the cases about the stamp read the first.
const disputedWrite = () =>
  db.orders.updateMany.mock.calls
    .map((call: any) => call[0])
    .find((args: any) => args?.data && "refundStatus" in args.data);
// The decision write now carries the order's folded state snapshot and the version stamp the
// event writer adds (utils/order-events.ts), so a case reads the refund fields off it instead
// of comparing the whole data object. The snapshot's own content is pinned where it is folded
// (order-projection.spec.ts), and what this file is about is the refund state and the row it
// lands on.
const refundData = (write: any) => ({
  refundStatus: write?.data?.refundStatus,
  updatedAt: write?.data?.updatedAt,
});
const stampWrite = () =>
  db.orders.updateMany.mock.calls
    .map((call: any) => call[0])
    .find((args: any) => args?.data && "needsReconciliationAt" in args.data);
// The won arm's where is now an AND of the stamp clause and the dispute it is about
// (row 1434), so the stamp clause is read out of the AND rather than off the top level.
const stampClause = (where: any) =>
  (where?.AND ?? []).find(
    (clause: any) =>
      Array.isArray(clause?.OR) &&
      clause.OR.some((arm: any) => "reconciliationKind" in arm || "reconciliationReason" in arm),
  ) ?? where;

import { unset } from "@packages/libs/mongo/unset";
import {
  DEFAULT_RECONCILIATION_REASON,
  DISPUTE_RECONCILIATION_REASON,
  disputeStampWhere,
} from "@packages/utils/reconciliation-reason";
const { resetRawCommandDoubles } = require("../helpers/raw-command");

import { chargebackWinClearData } from "@packages/utils/reconciliation-chargeback";

// Row 1189. The two clears below are queries, so what they mean is which rows they match.
// Matching them here the way the store would - every top-level key equal, an OR arm true
// when all of its own keys are - is what keeps these cases about the stamp rather than
// about the shape of the object literal.
const armMatches = (arm: Record<string, any>, row: Record<string, any>) =>
  Object.entries(arm).every(([key, value]) => {
    if (value && typeof value === "object" && "isSet" in value) {
      return value.isSet === (row[key] !== undefined && row[key] !== null);
    }
    // The unknown-kind arm asks for a value outside the known list. A model that cannot read
    // this shape would answer "no" for the arm and leave the arm untested while every other
    // expectation stayed green, which is why it is modelled rather than skipped.
    if (value && typeof value === "object" && "notIn" in value) {
      return !(value.notIn as unknown[]).includes(row[key]);
    }
    return (row[key] ?? null) === value;
  });
const whereMatches = (where: Record<string, any>, row: Record<string, any>): boolean =>
  Object.entries(where).every(([key, value]) => {
    // An AND array is every clause true; a clause may itself carry an OR.
    if (key === "AND") return (value as any[]).every((clause) => whereMatches(clause, row));
    if (key === "OR") return (value as any[]).some((arm) => armMatches(arm, row));
    return (row[key] ?? null) === value;
  });

describe("charge.dispute.created", () => {
  it("blocks shipping by marking the orders disputed", async () => {
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { paymentIntentId: "pi_1", AND: [NOT_REFUNDED_OR_OWED] },
      data: { refundStatus: "disputed", updatedAt: expect.any(Date)      },
    });
  });

  it("does not put the order back on hold when the opening is replayed after the matching win", async () => {
    db.chargeback_disputes.findMany.mockResolvedValueOnce([{ orderId: "o1", disputeId: "dp_1", state: "won" }]);

    const { res, next } = await run("charge.dispute.created", {
      id: "dp_1", payment_intent: "pi_1", amount: 25000, currency: "egp",
    });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.chargeback_disputes.upsert).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.order_events.create).not.toHaveBeenCalled();
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("stamps every order of the payment, including one whose refund is already queued", async () => {
    // The hole this closes: the "disputed" write below skips a queued refund, so
    // nothing marked that order and the settle job paid it while the bank was
    // pulling the money back. The stamp is what the queue, the claim filters and
    // the settle job read, so it goes on every order of the payment.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled", refundStatus: "pending" }]);

    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    expect(stampWrite().where).toEqual({
      paymentIntentId: "pi_1",
      // A soft-deleted order is stamped into a queue it can never appear in.
      isDeleted: false,
      // And a row that already waits keeps its stamp: re-stamping would move its
      // timestamp to now, and the queue sorts oldest first. The loss record answers
      // the other question - an order whose recorded loss belongs to another dispute
      // is stamped again, one already stamped for this dispute is not.
      AND: [
        unset("needsReconciliationAt"),
        {
          OR: [
            unset("chargebackLostAt"),
            { chargebackDisputeId: { isSet: true, not: "dp_1" } },
          ],
        },
      ],
    });
    // The stamp carries the dispute it is for, which is what the arm above matches on.
    expect(stampWrite().data.chargebackDisputeId).toBe("dp_1");
    expect(stampWrite().data.needsReconciliationAt).toBeInstanceOf(Date);
    // The stamp carries why it was written: that is what a won dispute reads to
    // decide which stamps are its to take off, so a stamp for another reason
    // (an order whose stock was released) survives a dispute about this payment.
    expect(stampWrite().data.reconciliationReason).toBe(DISPUTE_RECONCILIATION_REASON);
    // Row 1189: written in the same update, so the win-clear above can match on it.
    expect(stampWrite().data.reconciliationKind).toBe("dispute");
    // And the refund it found is still there to resume if the dispute is won.
    expect(disputedWrite().data.refundStatus).toBe("disputed");
  });

  it("does not mark an order that was already refunded as disputed", async () => {
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    // #993 widened the list this handler refuses to overwrite, so the write below
    // now skips "manual_pending" too; the stamp is what marks those orders.
    const where = disputedWrite().where;
    expect(JSON.stringify(where)).toContain('"refundStatus":{"notIn":["refunded","pending","manual","manual_pending","unverified"]}');
    expect(JSON.stringify(where)).toContain('"refundStatus":{"isSet":false}');
  });

  it("does not overwrite a refund the buyer is still owed", async () => {
    // Cancelled with refundStatus "pending": the money has not gone back yet.
    // Marking it disputed would drop that, and a won dispute clears the flag, so
    // the refund would never happen.
    db.orders.findMany.mockResolvedValue([{ ...order, status: "Cancelled", refundStatus: "pending" }]);
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });
    const where = JSON.stringify(disputedWrite().where);
    expect(where).toContain('"pending"');
    expect(where).toContain('"manual"');
  });

  it("tells the seller and an admin", async () => {
    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toContain("seller-1");
    expect(receivers).toContain("admin-1");
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback opened");
  });

  it("the opened notice counts only the orders it blocked, not a refunded one", async () => {
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 250, refundStatus: null },
      { ...order, id: "o2", total: 100, refundStatus: "refunded" },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 35000,
      currency: "egp",
    });

    const message = db.notifications.create.mock.calls[0][0].data.message as string;
    expect(message).toContain("1 order(s) worth 250.00 EGP");
    expect(message).not.toContain("worth 350.00");
  });

  it("does not overwrite the state a case lane decided", async () => {
    // A case decided "manual_pending" holds the order until a person settles it,
    // and the case's settle route writes where refundStatus is still
    // "manual_pending". A dispute that stamped the order "disputed" would make
    // that settle write match nothing, so the case could record nothing.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", status: "decided", refundStatus: "manual_pending" },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 25000,
      currency: "egp",
    });

    // The stamp write now comes first, so the refund-state write is found by what
    // it sets rather than by its position.
    const where = disputedWrite().where;
    expect(JSON.stringify(where)).toContain(
      '"notIn":["refunded","pending","manual","manual_pending","unverified"]',
    );
  });

  it("the opened notice does not count an order a case lane holds", async () => {
    // The order is skipped by the stamp above, so it is not blocked by this
    // event and its total does not belong in the notice.
    db.orders.findMany.mockResolvedValue([
      { ...order, id: "o1", total: 250, refundStatus: null },
      { ...order, id: "o2", total: 100, status: "decided", refundStatus: "manual_pending" },
    ]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    await run("charge.dispute.created", {
      id: "dp_1",
      payment_intent: "pi_1",
      reason: "fraudulent",
      amount: 35000,
      currency: "egp",
    });

    const message = db.notifications.create.mock.calls[0][0].data.message as string;
    expect(message).toContain("1 order(s) worth 250.00 EGP");
  });

  it("flags a dispute that matches no order for reconciliation", async () => {
    db.orders.findMany.mockResolvedValue([]);

    await run("charge.dispute.created", { id: "dp_1", payment_intent: "pi_9", amount: 100 });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
  });

  it("flags a dispute with no payment intent", async () => {
    await run("charge.dispute.created", { id: "dp_1", amount: 100 });

    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
  });
});

describe("charge.dispute.closed", () => {
  it("records the dispute that lost, and matches on it, so the same event cannot stamp twice", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
    });

    const write = stampWrite();
    // The identity is written with the stamp...
    expect(write.data.chargebackDisputeId).toBe("dp_1");
    // ...and the stamp matches on it, which is what separates this dispute's
    // re-delivery from a second, distinct chargeback on the same payment.
    expect(JSON.stringify(write.where)).toContain("dp_1");
  });

  it("keeps a loss recorded for another dispute when it stamps this one, and names its own beside it", async () => {
    // Row 1292. The stamp's second arm matches a row whose recorded loss is another
    // dispute's - its own comment says such a row "is stamped again" - and the write used
    // to stamp it while leaving that other dispute's loss in place. Both loss columns mean
    // the loss currently recorded for this payment, and `chargebackLossRecorded` answers on
    // them, so a row stamped for dispute two carried dispute one's amount: the hand-payout
    // guard refused a payout over a loss this dispute has not decided, and the figure
    // outlived the dispute it belonged to.
    await run("charge.dispute.closed", {
      id: "dp_2",
      payment_intent: "pi_1",
      status: "lost",
      amount: 40000,
    });

    const write = stampWrite();
    // This case used to assert that both loss columns were cleared with the marker, and its
    // comment explained why that was right: one column, one dispute id, and a figure that meant
    // "the loss currently recorded for this payment". Row 2054 showed what that costs - the
    // second dispute erased the first loss and the seller's revenue overstated by it - so the
    // expectation is now the opposite one, deliberately. The stamp still names its own dispute,
    // and the loss columns are left alone: the figure is the roll-up of every dispute the order
    // names, and this write no longer writes it at all.
    expect(write.data.chargebackLostAt).toBeUndefined();
    expect(write.data.chargebackLostMinor).toBeUndefined();
    expect(write.data.chargebackDisputeId).toBe("dp_2");
    // And the dispute is named on the order, beside whatever it already carried.
    const push = (db.orders.updateMany as jest.Mock).mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data?.chargebackLossIds);
    expect(push.data.chargebackLossIds).toEqual({ push: ["dp_2"] });
  });

  it("unblocks shipping when the dispute is won", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
    });

    // The state clear is scoped to the dispute that was won (row 1434), so the row it
    // matches is asserted rather than the literal: a disputed order carrying this
    // dispute matches, one carrying another dispute's does not (pinned below).
    const clear = disputedWrite();
    expect(refundData(clear)).toEqual({ refundStatus: null, updatedAt: expect.any(Date) });
    expect(
      whereMatches(clear.where, {
        id: "o1",
        refundStatus: "disputed",
        chargebackDisputeId: "dp_1",
      }),
    ).toBe(true);
  });

  it("clears the stamp when the dispute is won, so the refund it paused resumes", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
    });

    const where = stampWrite().where as any;
    expect(stampClause(where)).toEqual({ paymentIntentId: "pi_1", OR: disputeStampWhere().OR });
    expect(
      whereMatches(where, {
        paymentIntentId: "pi_1",
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        chargebackDisputeId: "dp_1",
      }),
    ).toBe(true);
    expect(stampWrite().data.needsReconciliationAt).toBeNull();
    expect(stampWrite().data.reconciliationReason).toBeNull();
  });

  it("clears the stamp on every order the dispute stamped, a paid one included", async () => {
    // The dead end the first cut of this left: a paid order was stamped on the
    // loss and cleared on the win only where its refundStatus was "pending", so
    // it kept a stamp that nothing would take off, in a queue it cannot be
    // closed from. Matching the reason this handler writes finds every stamp the
    // dispute put down - the paid order and the queued refund alike - and leaves
    // every other stamp where it is.
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
    });

    const where = stampWrite().where as any;
    const rows = [
      // Stamped before the kind existed: the sentence is the only thing that says which
      // family this row is, so it has to keep clearing.
      { id: "paid", paymentIntentId: "pi_1", refundStatus: null, reconciliationReason: DISPUTE_RECONCILIATION_REASON },
      { id: "queued", paymentIntentId: "pi_1", refundStatus: "pending", reconciliationReason: DISPUTE_RECONCILIATION_REASON },
      // Stamped since: the kind says it, and the sentence is history.
      { id: "kind-only", paymentIntentId: "pi_1", refundStatus: null, reconciliationKind: "dispute" },
      // A kind this code does not know, with the dispute sentence. The readers fall back to the
      // sentence and call it a dispute, so the clear has to match it too; before the fourth arm
      // it matched none of the other three, and the row was a dispute to every predicate and to
      // neither of the writes.
      { id: "typo-kind", paymentIntentId: "pi_1", refundStatus: null, reconciliationKind: "disput", reconciliationReason: DISPUTE_RECONCILIATION_REASON },
      // A stock stamp. Its sentence is the stock one, and it must survive the clear.
      { id: "stock", paymentIntentId: "pi_1", refundStatus: null, reconciliationReason: DEFAULT_RECONCILIATION_REASON, reconciliationKind: "stranded_payment" },
      // The reverse: a stock kind with the dispute sentence left on it by an old edit. The
      // kind decides, so the sentence does not clear it.
      { id: "stock-with-dispute-sentence", paymentIntentId: "pi_1", refundStatus: null, reconciliationKind: "stranded_payment", reconciliationReason: DISPUTE_RECONCILIATION_REASON },
      { id: "other-payment", paymentIntentId: "pi_2", refundStatus: null, reconciliationReason: DISPUTE_RECONCILIATION_REASON },
    ];
    const cleared = rows.filter((o) => whereMatches(where, o));
    expect(cleared.map((o) => o.id)).toEqual(["paid", "queued", "kind-only", "typo-kind"]);
    // By reason alone: no refund state narrows it, which is what took the paid
    // order out of the dead end.
    expect(stampClause(where)).not.toHaveProperty("refundStatus");
    expect(stampClause(where)).not.toHaveProperty("needsReconciliationAt");
  });

  it("leaves a stamp written for a stock reason through a won dispute", async () => {
    // An order stamped paid-without-stock when its stock was released is
    // abandoned with no refund state. Clearing its stamp would leave it
    // abandoned, unstamped and unrefunded, and the intent sweep would then pay a
    // full refund the dispute system has just decided the buyer was not owed.
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
    });

    const where = stampWrite().where as any;
    const stockStamped = {
      id: "stock",
      paymentIntentId: "pi_1",
      reconciliationReason: DEFAULT_RECONCILIATION_REASON,
    };
    // The stamp is the whole guard: a clear that matched the payment alone would take this
    // stamp with it.
    expect(whereMatches(where, stockStamped)).toBe(false);
    expect(stampClause(where).paymentIntentId).toBe("pi_1");
    expect(JSON.stringify(stampClause(where).OR)).toContain('"dispute"');
  });

  it("leaves the stamp on a lost dispute, so the row stays in the reconciliation queue", async () => {
    // Nothing closes it automatically: the settle job skips a stamped order and
    // the clear route refuses it, which is the cost the row accepts - a row a
    // person can see and cannot close.
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
    });

    expect(stampWrite().data.needsReconciliationAt).toBeInstanceOf(Date);
    const cleared = db.orders.updateMany.mock.calls
      .map((call: any) => call[0])
      .find((args: any) => args?.data?.needsReconciliationAt === null);
    expect(cleared).toBeUndefined();
  });

  it("keeps the order blocked when the dispute is lost", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
    });

    expect(disputedWrite().data.refundStatus).toBe("disputed");
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback lost");
  });

  it("unblocks shipping when an inquiry closes as warning_closed", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "warning_closed",
      amount: 25000,
    });

    // The state clear is scoped to the dispute that was won (row 1434), so the row it
    // matches is asserted rather than the literal: a disputed order carrying this
    // dispute matches, one carrying another dispute's does not (pinned below).
    const clear = disputedWrite();
    expect(refundData(clear)).toEqual({ refundStatus: null, updatedAt: expect.any(Date) });
    expect(
      whereMatches(clear.where, {
        id: "o1",
        refundStatus: "disputed",
        chargebackDisputeId: "dp_1",
      }),
    ).toBe(true);
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback won");
  });

  it("unblocks shipping when the dispute closes as prevented", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "prevented",
      amount: 25000,
    });

    // The state clear is scoped to the dispute that was won (row 1434), so the row it
    // matches is asserted rather than the literal: a disputed order carrying this
    // dispute matches, one carrying another dispute's does not (pinned below).
    const clear = disputedWrite();
    expect(refundData(clear)).toEqual({ refundStatus: null, updatedAt: expect.any(Date) });
    expect(
      whereMatches(clear.where, {
        id: "o1",
        refundStatus: "disputed",
        chargebackDisputeId: "dp_1",
      }),
    ).toBe(true);
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback won");
  });

// Row 1455: the bank can hand the money back, and until this arm existed nothing
// listened. A lost chargeback left the seller debited for a loss the bank reversed,
// and a `closed` event that never arrived left no other signal to recover it.
describe("the bank returns the money from a dispute", () => {
  const lostOrder = {
    ...order,
    refundStatus: "disputed",
    chargebackLostAt: new Date("2026-12-04T09:00:00Z"),
    chargebackLostMinor: 25000,
    chargebackDisputeId: "dp_1",
  };

  // The shape the stamp clause matches, so a where can be asserted by the rows it reaches
  // rather than by its own literal.
  const stampedRow = (disputeId?: string) => ({
    paymentIntentId: "pi_1",
    refundStatus: "disputed",
    reconciliationKind: "dispute",
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    ...(disputeId === undefined ? {} : { chargebackDisputeId: disputeId }),
  });

  const reinstated = (over: Record<string, any> = {}) =>
    run("charge.dispute.funds_reinstated", {
      id: "dp_1",
      payment_intent: "pi_1",
      // Still "lost": a payment whose loss the bank reversed can keep that word on the
      // dispute, so the arm must not read it as the money's last word.
      status: "lost",
      amount: 25000,
      currency: "egp",
      reason: "fraudulent",
      ...over,
    });

  it("leaves the order saying a refund is owed, in the handler's own order", async () => {
    // Two writes decide what the order says about the money, and this handler makes both: the
    // closed arm records `chargeback_won`, and the reinstatement below it records the commitment
    // that puts the reservation back. The fold has no precedence - an arm's fields are spread over
    // the state - so the state is the LAST fact's word, which makes the order of those two blocks
    // load-bearing. Nothing else in the tree asserts it, and the wiring cases above cannot: they
    // double both arms, so no log is written at all.
    //
    // So this case runs the real handler with the real arm and folds the log it produced. Move the
    // reinstatement above the closed arm's write and this reds on `paid`: the win's own word, with
    // a hand refund reserved and owed underneath it.
    const actual = jest.requireActual("../../apps/order-service/src/utils/case-refund-reinstated");
    (restoreCaseRefundClosedByChargeback as jest.Mock).mockImplementation(
      actual.restoreCaseRefundClosedByChargeback,
    );

    const closedCase = {
      id: "case-1",
      orderId: "o1",
      status: "closed",
      decidedAt: "2026-12-01T09:00:00Z",
      decisionAmountMinor: 10000,
      refundStatus: "manual_settled",
      refundCloseReason: "chargeback_closed_without_payout",
    };
    db.order_cases.aggregateRaw = caseRowsAggregateRaw([closedCase]);
    db.order_cases.findUnique = jest.fn(async () => ({ ...closedCase }));
    db.order_cases.count = jest.fn(async () => 0);
    db.order_cases.updateMany = jest.fn(async () => ({ count: 1 }));
    db.case_events = { create: jest.fn(async (args: any) => args?.data ?? {}) };

    const stored: any = {
      ...order,
      total: 25000,
      refundStatus: "disputed",
      refundedMinor: 0,
      refundSettledMinor: 0,
      refundSettledBaseMinor: null,
      refundSettledAt: null,
      refundOwedMinor: 0,
      userId: "buyer-1",
      chargebackLostAt: new Date("2026-12-04T09:00:00Z"),
      chargebackLostMinor: 25000,
      chargebackDisputeId: "dp_1",
    };
    db.orders.findMany.mockResolvedValue([stored]);
    db.orders.findUnique.mockImplementation(async () => ({
      ...stored,
      stateVersion: versionsOf().get("o1") ?? 1,
      stateProjection: null,
    }));
    // The arm writes the reservation with `orders.update` inside the transaction, and the module
    // mock has no such delegate: this is the case that needs it, so it is created here rather
    // than widened for every case in the file.
    db.orders.update = jest.fn(async (args: any) => {
      Object.assign(stored, args?.data ?? {});
      return { ...stored };
    });
    db.orders.updateMany.mockImplementation(async (args: any) => {
      for (const [field, value] of Object.entries(args?.data ?? {})) {
        if (value === null || typeof value !== "object") stored[field] = value;
      }
      return { count: 1 };
    });
    db.notifications.create.mockResolvedValue({});

    await reinstated();

    const written = db.order_events.create.mock.calls
      .map((call: any[]) => call[0]?.data)
      .filter(Boolean);
    expect(written.map((row: any) => row.kind)).toEqual(["chargeback_won", "refund_committed"]);

    const folded = foldLogState(written as any[]);
    expect(folded).not.toBeNull();
    // The reinstatement names its window - `manual_pending`, the queue paying what a person owes -
    // so the fold answers that window. It answered `refund_pending` for every commitment until the
    // fold read the key, which is the false sentence on this row: nothing is watching it.
    expect(folded!.fields.moneyState).toBe("manual_pending");
    expect(folded!.fields.committedMinor).toBe(10000);
  });

  it("re-prices the case's hand refund on the payment's orders, which the cleared list never names", async () => {
    // Two orders on the payment, so the two lists differ rather than both being "whatever the
    // where matched": one still reads "disputed" and is claimed by the win, one carries no
    // refund state (the shape a lost-chargeback close leaves) and is not. The arm must be handed
    // both - a wiring to `blockedOrderIds` would name only the claimed one, and the assertion
    // fails on the list rather than on a mock's ignorance of the where.
    const claimedOrder = {
      ...order,
      id: "o1",
      refundStatus: "disputed",
      chargebackDisputeId: "dp_1",
    };
    const releasedOrder = {
      ...order,
      id: "o2",
      refundStatus: null,
      chargebackLostAt: new Date("2026-12-04T09:00:00Z"),
      chargebackLostMinor: 25000,
      chargebackDisputeId: "dp_1",
    };
    db.orders.findMany.mockResolvedValue([claimedOrder, releasedOrder]);
    // The claim is answered per row: it matches the order that still reads "disputed" and
    // nothing else. The stamp writes name no id, so they match as they would in the store.
    const rows: Record<string, any> = { o1: claimedOrder, o2: releasedOrder };
    db.orders.updateMany.mockImplementation(async (args: any) => {
      const row = rows[String(args?.where?.id)];
      if (!row) return { count: 1 };
      const wanted = args?.where?.refundStatus;
      return { count: wanted === undefined || (row.refundStatus ?? null) === wanted ? 1 : 0 };
    });

    await reinstated();

    expect(repriceCaseRefundForReinstatedLoss).toHaveBeenCalledTimes(1);
    expect(repriceCaseRefundForReinstatedLoss).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orderIds: ["o1", "o2"], disputeId: "dp_1" }),
    );
    // The other shape the same event produces, reached with the same population: a case the
    // chargeback closed rather than left waiting.
    expect(restoreCaseRefundClosedByChargeback).toHaveBeenCalledTimes(1);
    expect(restoreCaseRefundClosedByChargeback).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orderIds: ["o1", "o2"], disputeId: "dp_1" }),
    );
  });

  it("hands a chargeback-closed refund back to the queue, and says so", async () => {
    (restoreCaseRefundClosedByChargeback as jest.Mock).mockResolvedValueOnce({
      repriced: [{ orderId: "o1", caseId: "case-1", amountMinor: 10000 }],
      skipped: [],
    });

    await reinstated();

    const lines = (logger.warning as jest.Mock).mock.calls.map((call) => String(call[0]));
    const restoreLine = lines.find((line) => line.includes("handed the refund a chargeback closed back"));
    expect(restoreLine).toBeDefined();
    // The line has to say the money has not moved, or a reader takes it for a payout.
    expect(restoreLine).toContain("Nothing was paid");
  });

  it("logs one line per skipped order, with the reason that names it", async () => {
    // A skipped order is exactly the row that stays closed to the settle route, so the count
    // alone ("left 1 order(s) alone") tells a reader that something was left behind without
    // telling them which row or why. The line is the only place the reason reaches anybody.
    (repriceCaseRefundForReinstatedLoss as jest.Mock).mockResolvedValueOnce({
      repriced: [],
      skipped: [{ orderId: "o1", why: "the order records no total, so a reservation on it cannot be checked" }],
    });

    await reinstated();

    const lines = (logger.warning as jest.Mock).mock.calls.map((call) => String(call[0]));
    const skipLine = lines.find((line) => line.includes("left order o1 alone"));
    expect(skipLine).toBeDefined();
    expect(skipLine).toContain("records no total");
  });

  it("queues a refusal that leaves the reservation owed, and only that refusal", async () => {
    // The log line is read once; a record waits for a person and repeats daily until the payment
    // is settled. A case deleted under the reservation is a gap nothing in the tree fills, so it
    // is queued under its own key - the event AND the order, because one payment can carry
    // several orders and keyed on the event alone the second refusal would replace the first. A
    // case somebody moved on is the answer itself, and queuing it would ask a person to undo a
    // deliberate move.
    (repriceCaseRefundForReinstatedLoss as jest.Mock).mockResolvedValueOnce({
      repriced: [],
      skipped: [
        {
          orderId: "o1",
          why: "the reservation was not recorded (case_gone): the case this reservation was priced from no longer exists",
          reason: "case_gone",
        },
        {
          orderId: "o2",
          why: "the reservation was not recorded (case_moved_on): the case's refund is now \"manual_settled\"",
          reason: "case_moved_on",
        },
      ],
    });

    await reinstated();

    const refused = (cache.hset as jest.Mock).mock.calls.filter((call) =>
      String(call[1]).includes("case-refund-refused"),
    );
    expect(refused.map((call) => String(call[1]))).toEqual(["evt_d1:case-refund-refused:o1"]);
    const queued = JSON.parse(refused[0][2]);
    expect(queued.kind).toBe("case-refund-reprice-refused");
    expect(queued.reason).toBe("case_gone");
    expect(queued.orderIds).toEqual(["o1"]);
  });

  it("records a restore miss under its own key, so it cannot overwrite the sibling's record", async () => {
    // The same reason the re-price's key is separate: three arms can fail on one event, and keyed
    // on the event alone the last one replaces the label the first wrote.
    (restoreCaseRefundClosedByChargeback as jest.Mock).mockRejectedValueOnce(new Error("case write failed"));

    await reinstated();

    const fields = (cache.hset as jest.Mock).mock.calls.map((call) => String(call[1]));
    expect(fields).toContain("evt_d1:case-refund-restore-missed");
    const errors = (logger.error as jest.Mock).mock.calls.map((call) => String(call[0]));
    const line = errors.find((entry) => entry.includes("could not be handed back")) ?? "";
    // What a person is told has to be true: the case stays settled and nothing pays it.
    expect(line).toContain("stays settled");
  });

  it("records a re-price miss under its own key, so the reopen's record is not overwritten", async () => {
    // Both reinstatement arms can fail on one event, and keyed on the event alone the second
    // record replaces the first - same payment, same admin, same instruction, but the label a
    // person reads would be gone.
    (repriceCaseRefundForReinstatedLoss as jest.Mock).mockRejectedValueOnce(new Error("orders write failed"));

    await reinstated();

    const fields = (cache.hset as jest.Mock).mock.calls.map((call) => String(call[1]));
    expect(fields).toContain("evt_d1:case-refund-reprice-missed");
    const errors = (logger.error as jest.Mock).mock.calls.map((call) => String(call[0]));
    // The sentence a person reads must not promise a hand route the tree does not have: nothing
    // writes the reservation back, and the reopen only works when the order still records at
    // least the decision's amount - which in this shape it usually does not.
    const pathLine = errors.find((line) => line.includes("could not be re-priced")) ?? "";
    expect(pathLine).toContain("No route in the tree writes the reservation back");
    expect(pathLine).toContain("at least the decision's amount");
    // The key, not a coordinate: a line number inside a sentence a person reads is a fact that
    // rots, and this one had already moved by three lines in two commits.
    expect(pathLine).toContain("stripe-event:<id>");
    expect(pathLine).not.toContain("orders.ts:");
  });

  it("does not re-price anything on a close that is not a reinstatement", async () => {
    db.orders.findMany.mockResolvedValue([lostOrder]);

    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
      currency: "egp",
    });

    expect(repriceCaseRefundForReinstatedLoss).not.toHaveBeenCalled();
    // Neither shape: a lost or closed dispute returns no money, so nothing is owed again.
    expect(restoreCaseRefundClosedByChargeback).not.toHaveBeenCalled();
  });

  it("clears the loss record and its stamp, the same clear a win writes", async () => {
    db.orders.findMany.mockResolvedValue([lostOrder]);

    await reinstated();

    const stamp = stampWrite();
    // A reinstatement carries the dispute it is about, so its clear is scoped to that dispute
    // the same way a win is (row 1434): the row carrying it matches, and a row whose money the
    // bank kept on another dispute does not.
    expect(whereMatches(stamp.where, stampedRow("dp_1"))).toBe(true);
    expect(whereMatches(stamp.where, stampedRow("dp_9"))).toBe(false);
    expect(whereMatches(stamp.where, stampedRow())).toBe(true);
    expect(stamp.data).toEqual({ ...chargebackWinClearData(), updatedAt: expect.any(Date) });
  });

  it("takes the order off the blocked state a lost chargeback put it in", async () => {
    db.orders.findMany.mockResolvedValue([lostOrder]);

    await reinstated();

    // Scoped to the dispute the reinstatement is about, for the reason the stamp is: clearing
    // this on a row whose own dispute is still open would unblock shipping on money the bank
    // kept. The claim names one order and one dispute - "dp_1" is the only id in the arm - so a
    // row carrying another dispute's id cannot match it.
    const cleared = db.orders.updateMany.mock.calls
      .map((call: any) => call[0])
      .find((args: any) => args?.data && "refundStatus" in args.data);
    expect(refundData(cleared)).toEqual({ refundStatus: null, updatedAt: expect.any(Date) });
    expect(cleared.where).toEqual({
      id: "o1",
      refundStatus: "disputed",
      AND: [
        {
          OR: [
            { chargebackDisputeId: null },
            { chargebackDisputeId: { isSet: false } },
            { chargebackDisputeId: "dp_1" },
          ],
        },
      ],
    });
  });

  // The two rows a reversal leaves: the debit the chargeback wrote and the credit a won
  // dispute writes. Seeded together because the sentence below is a claim about the ledger,
  // and the notice is now built from the ledger rather than from the fact that a sync was
  // called.
  const reversedRows = [
    { orderId: "o1", entryType: "chargeback_loss", direction: "debit", amountMinor: 25000 },
    { orderId: "o1", entryType: "chargeback_won", direction: "credit", amountMinor: 25000 },
  ];
  const noticeFor = (receiverId: string) =>
    db.notifications.create.mock.calls
      .map((call: any) => call[0].data)
      .find((data: any) => data.receiverId === receiverId);

  it("says the funds came back rather than claiming the dispute was won", async () => {
    db.orders.findMany.mockResolvedValue([lostOrder]);
    db.ledger_entries.findMany.mockResolvedValue(reversedRows);

    await reinstated();

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.title).toBe("Chargeback funds returned");
    // The seller's debit is the money this row is about, so the sentence names it - and the
    // rows above are what makes that sentence true.
    expect(notice.message).toContain("seller's debit is reversed");
  });

  it("does not say the debit is reversed when the wallet write did not land", async () => {
    db.orders.findMany.mockResolvedValue([lostOrder]);
    // The debit is in the wallet and no credit covers it: the sync the handler ran was the
    // quiet one, so its failure was logged and the handler carried on to build this notice.
    db.ledger_entries.findMany.mockResolvedValue([
      { orderId: "o1", entryType: "chargeback_loss", direction: "debit", amountMinor: 25000 },
    ]);

    await reinstated();

    // The assertion that carries the behaviour: the seller is not told the record holds
    // something it does not. "Nothing is needed from you" is pinned here too: it is true
    // only because the rows were read and show the debit, and dropping it would leave the
    // seller with a gap and no answer.
    expect(noticeFor("seller-1").message).not.toContain("debit is reversed");
    expect(noticeFor("seller-1").message).toContain("does not cover it");
    expect(noticeFor("seller-1").message).toContain("still shows the debit");
    expect(noticeFor("seller-1").message).toContain("Nothing is needed from you");
    // And the admin is told which order needs a person, so the gap has an owner.
    expect(noticeFor("admin-1").message).toContain("does not cover it");
    expect(noticeFor("admin-1").message).toContain("a person has to settle it");
  });

  it("says what it can about a notice that covers no order it reversed", async () => {
    // Every order of the payment is refunded or already owed, so the sync is skipped and
    // the notice covers no order at all. The sentence may say that much and no more: the
    // rows of those orders were never read, so a sentence about what the wallet holds
    // would be a claim about a record nobody looked at - which is the shape this row is.
    db.orders.findMany.mockResolvedValue([{ ...lostOrder, refundStatus: "refunded" }]);
    db.ledger_entries.findMany.mockResolvedValue([]);

    await reinstated();

    expect(noticeFor("seller-1").message).toContain(
      "No debit was reversed here for the orders this notice covers.",
    );
    expect(noticeFor("seller-1").message).not.toContain("chargeback debit is recorded");
    expect(noticeFor("seller-1").message).not.toContain("debit is reversed");
    // The admin's copy is built from the same empty list and says the same thing.
    expect(noticeFor("admin-1").message).toContain(
      "No debit was reversed here for the orders this notice covers.",
    );
  });

  it("does not claim a reversal when no chargeback debit was ever recorded", async () => {
    // An order that never earned has no money for the bank to take back, so there is no
    // debit to reverse and the wallet shows no credit either. Saying the debit is reversed
    // would describe a movement that never happened.
    db.orders.findMany.mockResolvedValue([lostOrder]);
    db.ledger_entries.findMany.mockResolvedValue([]);

    await reinstated();

    expect(noticeFor("seller-1").message).not.toContain("debit is reversed");
    expect(noticeFor("seller-1").message).toContain("nothing to reverse");
  });

  it("claims no reversal when the wallet cannot be read back", async () => {
    // The one state that is not a state: a read that failed. The notice must not say the
    // debit is reversed on the strength of a sync whose outcome nobody saw - and it must
    // not say the wallet still shows the debit either, because the write may have landed
    // and only the confirmation failed. So it asks the seller to look, and it does not
    // borrow the standing case's "nothing is needed from you".
    db.orders.findMany.mockResolvedValue([lostOrder]);
    db.ledger_entries.findMany.mockRejectedValue(new Error("ledger unavailable"));

    await reinstated();

    expect(noticeFor("seller-1").message).not.toContain("debit is reversed");
    expect(noticeFor("seller-1").message).not.toContain("still shows the debit");
    expect(noticeFor("seller-1").message).not.toContain("Nothing is needed from you");
    expect(noticeFor("seller-1").message).toContain("could not be confirmed");
    expect(noticeFor("seller-1").message).toContain("Check the wallet");
  });

  it("writes nothing when Stripe delivers the same event again", async () => {
    // A replay is the case that matters: Stripe retries webhooks, and a second pass that
    // credited the seller twice would invent money. The claim at the top of the handler
    // answers it, and this pins that it does - by replaying the delivery, not by counting
    // how many times the handler ran.
    db.orders.findMany.mockResolvedValue([lostOrder]);
    await reinstated();
    const writesAfterFirst = db.orders.updateMany.mock.calls.length;
    const noticesAfterFirst = db.notifications.create.mock.calls.length;

    // The second delivery finds the claim already settled.
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue("processed");
    const { res } = await reinstated();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).toHaveBeenCalledTimes(writesAfterFirst);
    expect(db.notifications.create).toHaveBeenCalledTimes(noticesAfterFirst);
  });

  it("asks for reconciliation when the payment matches no order", async () => {
    db.orders.findMany.mockResolvedValue([]);

    await reinstated();

    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });
});

  it("keeps the order blocked for an unknown closed status", async () => {
    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "something_new",
      amount: 25000,
    });

    // One claim per order now, so the row is named by id rather than by the payment it
    // belongs to; the refund-vocabulary arm is the one this case is about.
    expect(disputedWrite().where).toEqual({ id: "o1", AND: [NOT_REFUNDED_OR_OWED] });
    expect(disputedWrite().data.refundStatus).toBe("disputed");
    expect(db.notifications.create.mock.calls[0][0].data.title).toBe("Chargeback closed");
  });
});

// Row 1434. A payment can carry a second chargeback after the first, and a win on one
// dispute must leave the loss a person recorded for the other exactly where it is: the
// bank kept that money. The clear used to run over every dispute-stamped order of the
// payment, because the stamp carried no dispute id to match on.
// A client that drops undefined filters before it builds the query. It is how a term like
// { chargebackDisputeId: undefined } becomes {}, and {} matches every row - the widening this
// guard exists to stop.
const asTheClientReadsIt = (where: any): any => {
  if (Array.isArray(where)) return where.map(asTheClientReadsIt);
  if (!where || typeof where !== "object") return where;
  return Object.fromEntries(
    Object.entries(where)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key,
        key === "AND" || key === "OR" ? asTheClientReadsIt(value) : value,
      ]),
  );
};

describe("a win clears the dispute it is about, and no other", () => {
  const stampedRow = (disputeId?: string) => ({
    paymentIntentId: "pi_1",
    reconciliationKind: "dispute",
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    ...(disputeId === undefined ? {} : { chargebackDisputeId: disputeId }),
  });

  it("does not match an order whose recorded loss belongs to another dispute", async () => {
    await run("charge.dispute.closed", {
      id: "dp_B",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
      currency: "egp",
    });

    const clear = stampWrite();
    expect(whereMatches(clear.where, stampedRow("dp_A"))).toBe(false);
    expect(whereMatches(clear.where, stampedRow("dp_B"))).toBe(true);
    // A row stamped before the id existed carries none, and a win is the only event
    // that can ever take its stamp off.
    expect(whereMatches(clear.where, stampedRow())).toBe(true);
  });

  // The stamp writes dispute.id unvalidated, so an empty or absent one reaches this where.
  // The OR matches the rows that carry no id at all - a legacy stamp, which only a win can
  // take off - and it must match nothing else. Built from an absent id, the arm becomes
  // { chargebackDisputeId: undefined }, a client that drops undefined filters leaves the OR
  // holding a bare {}, and {} matches every row: a win on a dispute nobody can name would
  // clear the loss a person recorded for another dispute on the payment.
  for (const disputeId of ["", undefined] as const) {
    const shape = disputeId === "" ? "empty" : "absent";
    it(`does not widen the clear to every stamped row when the dispute id is ${shape}`, async () => {
      await run("charge.dispute.closed", {
        id: disputeId,
        payment_intent: "pi_1",
        status: "won",
        amount: 25000,
        currency: "egp",
      });

      const clear = stampWrite();
      const where = asTheClientReadsIt(clear.where);
      expect(whereMatches(where, stampedRow("dp_A"))).toBe(false);
      expect(whereMatches(where, stampedRow("dp_B"))).toBe(false);
      // A row that carries no id keeps its arm: only a win can ever take a legacy stamp off.
      expect(whereMatches(where, stampedRow())).toBe(true);
    });
  }

  it("clears the disputed refund state only on the order whose dispute was won", async () => {
    await run("charge.dispute.closed", {
      id: "dp_B",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
      currency: "egp",
    });

    const stateClear = disputedWrite();
    const row = (disputeId: string) => ({
      id: "o1",
      refundStatus: "disputed",
      chargebackDisputeId: disputeId,
    });
    expect(whereMatches(stateClear.where, row("dp_A"))).toBe(false);
    expect(whereMatches(stateClear.where, row("dp_B"))).toBe(true);
  });

  it("records the dispute with the state the provider reported", async () => {
    await run("charge.dispute.closed", {
      id: "dp_B",
      payment_intent: "pi_1",
      status: "won",
      amount: 25000,
      currency: "egp",
    });

    // Row 1523: the row is written by the claim, before the order writes, so this is a
    // create on a payment nothing had recorded yet rather than an upsert after them.
    expect(db.chargeback_disputes.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: "o1",
        disputeId: "dp_B",
        state: "won",
        providerAmountMinor: 25000,
      }),
    });
  });

  it("does not put a decided dispute back to open when the created event is redelivered", async () => {
    await run("charge.dispute.created", {
      id: "dp_B",
      payment_intent: "pi_1",
      status: "needs_response",
      amount: 25000,
      currency: "egp",
    });

    const upsert = db.chargeback_disputes.upsert.mock.calls[0][0];
    expect(upsert.create.state).toBe("open");
    // The update must not carry a state at all: a redelivery would otherwise undo a win
    // or a loss, and the ledger's credit for a won dispute would never be written.
    expect(upsert.update.state).toBeUndefined();
  });
});

// The row's state is a money input, not a label: the seller ledger skips a "won" dispute
// in its debit loop and pays only a "won" one in its credit loop, and the win arm clears
// the order's loss record, its stamp and its disputed refund state. So a closed event that
// disagrees with the decision already recorded used to be applied as the last word:
// closed(won) over a lost row cleared the loss, credited a debit already written and
// unblocked shipping, and closed(lost) over the row a reinstatement had won put the loss
// back on money the bank had returned. Neither is an update; both are a second,
// contradicting decision, and only charge.dispute.funds_reinstated may take a loss off a
// dispute.
describe("a closed event that contradicts the dispute record", () => {
  // What the dispute row already says, one row per order.
  const recorded = (...states: string[]) =>
    db.chargeback_disputes.findMany.mockResolvedValue(
      states.map((state, index) => ({ orderId: `o${index + 1}`, state })),
    );

  const closed = (status: string) =>
    run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status,
      amount: 25000,
      currency: "egp",
    });

  it("does not apply a closed(won) over a row that records the loss", async () => {
    recorded("lost");

    const { res } = await closed("won");

    expect(res.status).toHaveBeenCalledWith(200);
    // Nothing that moves money: no stamp, no refund-state clear, no dispute row, no
    // wallet sync, and nothing told to the seller as if the dispute had been won.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.chargeback_disputes.upsert).not.toHaveBeenCalled();
    expect(syncSellerLedgerQuietly).not.toHaveBeenCalled();
    expect(db.notifications.create).not.toHaveBeenCalled();
    // Recorded where a person or a future alert can see it, naming both states.
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('reports "won", but order o1 records "lost"'),
    );
    // And settled, so Stripe's retry of the same event is a no-op rather than a second
    // refusal: the claim's value is what a redelivery is judged by.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
  });

  it("writes the queue record before it marks the event answered, so a refusal cannot swallow the retry", async () => {
    recorded("lost");
    // The queue's own read faults. That is the one failure its writer refuses on - it will not
    // replace a record whose clock it cannot see - so nothing about this event is recorded.
    cache.hget.mockRejectedValueOnce(new Error("Connection is closed."));

    const { next } = await closed("won");

    // The handler answers nothing and hands the failure on: that is what makes Stripe deliver
    // the event again.
    expect(next).toHaveBeenCalled();
    // The marker is NOT written. It is the one thing that answers a redelivery as a duplicate,
    // and the record it stands for does not exist - so a marker here is a refusal nobody wrote
    // down, on an order whose dispute record still disagrees with the event.
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
  });

  it("reaches the work on the redelivery instead of answering it as a duplicate", async () => {
    recorded("lost");
    // A real cache, because the redelivery is judged by it: the handler claims the event with
    // SET NX and releases the claim if it throws, so a double that always answers "OK" cannot
    // tell a delivery that was marked answered from one that was not.
    const store = new Map<string, string>();
    cache.set.mockImplementation(async (key: string, value: string, ...rest: any[]) => {
      if (rest.includes("NX") && store.has(key)) return null;
      store.set(key, value);
      return "OK";
    });
    cache.get.mockImplementation(async (key: string) => store.get(key) ?? null);
    cache.eval.mockImplementation(async (_script: any, _n: any, key: string, value: string) => {
      if (store.get(key) === value) store.delete(key);
      return 1;
    });
    // The queue's read faults, so the first attempt cannot record anything.
    cache.hget.mockRejectedValueOnce(new Error("Connection is closed."));
    await closed("won");
    cache.hset.mockClear();
    (logger.error as jest.Mock).mockClear();

    const { res, next } = await closed("won");

    // The second delivery is not a duplicate: it reaches the refusal, records it, and only then
    // marks the event answered.
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('reports "won", but order o1 records "lost"'),
    );
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_d1",
      expect.stringContaining("dispute-closed-contradiction"),
    );
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_d1", "needs-reconciliation", "EX", 86400);
  });
  it("does not put the loss back when a closed(lost) follows the reinstatement that won it", async () => {
    // "won" is the state charge.dispute.funds_reinstated writes. Applying this event would
    // stamp the order for reconciliation, clear its loss columns and mark it "disputed"
    // again: the bank returned the money and the order would say it kept it.
    recorded("won");

    await closed("lost");

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.chargeback_disputes.upsert).not.toHaveBeenCalled();
    expect(syncSellerLedgerQuietly).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('reports "lost", but order o1 records "won"'),
    );
  });

  it("does not overwrite a close that was neither a win nor a loss", async () => {
    recorded("closed_other");

    await closed("lost");

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.chargeback_disputes.upsert).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('reports "lost", but order o1 records "closed_other"'),
    );
  });

  it("refuses the whole event when one order of the payment contradicts it", async () => {
    // The writes below are per payment intent, not per order, so half a close is worse
    // than none: the rows would then disagree about the same dispute.
    db.orders.findMany.mockResolvedValue([order, { ...order, id: "o2" }]);
    recorded("open", "lost");

    await closed("won");

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.chargeback_disputes.upsert).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('order o2 records "lost"'));
  });

  it("leaves no marker on a decision it refused", async () => {
    // A refused close is not a decision that is waiting to be applied: nothing was written
    // for the sweep to finish, and a marker here would send it to re-apply the very event
    // this handler turned down.
    recorded("lost");

    await closed("won");

    const markerWrites = db.chargeback_disputes.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data ?? {})
      .filter((data: any) => data.ordersWrittenAt instanceof Date);
    expect(markerWrites).toHaveLength(0);
  });

  it("writes no marker for a reinstatement, which claims nothing", async () => {
    // funds_reinstated does not go through the claim: it is the one event allowed to take a
    // loss off a dispute, and the row's state is not what it decides. A marker written here
    // would claim a decision the sweep could re-apply over a row that never made one.
    db.chargeback_disputes.findMany.mockResolvedValue([{ orderId: "o1", state: "lost" }]);

    await run("charge.dispute.funds_reinstated", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
      currency: "egp",
    });

    const markerWrites = db.chargeback_disputes.updateMany.mock.calls
      .map((call: any[]) => call[0]?.data ?? {})
      .filter((data: any) => data.ordersWrittenAt instanceof Date);
    expect(markerWrites).toHaveLength(0);
  });

  it("reads the record for this dispute on the orders of this payment only", async () => {
    await closed("won");

    expect(db.chargeback_disputes.findMany).toHaveBeenCalledWith({
      where: { disputeId: "dp_1", orderId: { in: ["o1"] } },
      select: {
        orderId: true,
        state: true,
        decidedAt: true,
        providerAmountMinor: true,
        // The marker rides along so an undo puts it back rather than erasing a decision
        // that is still unapplied (utils/chargeback-writes-sweep.ts reads the null).
        ordersWrittenAt: true,
      },
    });
  });


  it("puts the refused close on the reconciliation queue, not only in the marker and the log", async () => {
    // The Redis marker makes Stripe's retry a no-op, and the log line is not something a
    // person reads. The queue is the hash an admin looks at, and every other
    // needs-reconciliation branch in this file writes to it.
    recorded("lost");

    await closed("won");

    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_d1",
      expect.stringContaining("dispute-closed-contradiction"),
    );
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_d1",
      expect.stringContaining("o1"),
    );
  });

  it("still applies a close over a dispute that is only open", async () => {
    // The guard must not refuse the ordinary path: created writes "open", and the close
    // is the decision that follows it.
    recorded("open");

    await closed("won");

    // Row 1523: the row is written by the claim, and the claim carries the state the read
    // saw, so a row that moved in between matches nothing.
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledWith({
      where: { disputeId: "dp_1", orderId: "o1", state: "open" },
      data: expect.objectContaining({ state: "won", decidedAt: expect.any(Date) }),
    });
    expect(stampWrite().data.needsReconciliationAt).toBeNull();
  });

  it("still applies a close to a dispute nothing has recorded yet", async () => {
    // A closed event can arrive before any created one, and no row is no decision: the
    // close is the decision and writes it. The create's unique key is the claim on this
    // path, which is why the write is a create rather than an update.
    await closed("lost");

    expect(db.chargeback_disputes.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: "o1",
        disputeId: "dp_1",
        state: "lost",
        decidedAt: expect.any(Date),
      }),
    });
    // No row to claim, so the claim's own update is never written: the create is the claim
    // on this path. The one updateMany here is the marker write that follows the order
    // writes, and it matches nothing because the create above already landed the decision.
    expect(
      db.chargeback_disputes.updateMany.mock.calls.map((call: any[]) => call[0].data),
    ).not.toContainEqual(expect.objectContaining({ state: expect.any(String) }));
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ disputeId: "dp_1", orderId: { in: ["o1"] } }),
        data: { ordersWrittenAt: expect.any(Date) },
      }),
    );
  });

  it("still applies a redelivered close that agrees with the record", async () => {
    // A redelivery of the same status must stay safe and must not read as a contradiction:
    // the row says lost, the event says lost, and the writes it repeats are the ones the
    // loss stamp's where clause and the ledger's per-dispute keys already refuse.
    recorded("lost");

    await closed("lost");

    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining("contradicts"));
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledWith({
      where: { disputeId: "dp_1", orderId: "o1", state: "lost" },
      data: expect.objectContaining({ state: "lost" }),
    });
    expect(stampWrite().data.needsReconciliationAt).toBeInstanceOf(Date);
  });

  it("does not consult the record for the reinstatement that is allowed to win", async () => {
    // funds_reinstated is the one event that takes a loss off a dispute, and it writes
    // over a row that says "lost" on purpose (orders.ts:1500-1511). A guard that ran for
    // every dispute event would refuse exactly that one.
    recorded("lost");

    await run("charge.dispute.funds_reinstated", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
      currency: "egp",
    });

    expect(db.chargeback_disputes.findMany).not.toHaveBeenCalled();
    expect(stampWrite().data.needsReconciliationAt).toBeNull();
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining("contradicts"));
  });
});

// Row 1523. The closed arm's decision was a read that decided and a write that re-tested
// nothing, so two closed events for one dispute with different ids - a late "lost" and a
// correction to "won" is what that looks like - both read the row while it said "open",
// both passed the guard, and both wrote. The record, the orders' loss columns, their refund
// state and the wallet each then took whichever event wrote last: the row could end "won"
// over an order still carrying the loss the other event stamped, or "lost" over an order
// whose loss the win had already cleared and whose refund state it unblocked.
//
// These cases hold the dispute row in a small store that answers a where the way the
// database does: an OR arm matches when all of its own keys equal the row, and `in` matches
// a member. That is what makes the claim a claim rather than a call, and it is the only way
// a case can tell "the write carried the state the read saw" from "the write happened".
describe("two closed events on one dispute (row 1523)", () => {
  type Row = {
    orderId: string;
    disputeId: string;
    paymentIntentId?: string;
    state: string | null;
    decidedAt?: Date;
    providerAmountMinor?: number | null;
    ordersWrittenAt?: Date | null;
  };
  let store: Row[];

  const keyOf = (row: { orderId: string; disputeId: string }) => `${row.orderId}:${row.disputeId}`;

  // One filter value against one cell, in the terms the database uses. Absent and an
  // explicit null are two different facts here on purpose: the decision marker depends on
  // telling them apart, and a store that answered null for both would make a case about
  // "a crash is a null marker, not an absent one" pass for the wrong reason. Measured on a
  // real mongod through this client: { isSet: false } matches absent only,
  // { isSet: true, equals: null } matches the explicit null alone, and { isSet: true }
  // matches both a null and a value.
  const valueMatches = (value: any, cell: any) => {
    const present = cell !== undefined;
    if (value && typeof value === "object") {
      if ("in" in value) return (value.in as unknown[]).includes(cell);
      if ("not" in value) return cell !== value.not;
      if ("isSet" in value) {
        if (!present) return value.isSet === false;
        if (value.isSet === false) return false;
        if ("equals" in value) return cell === value.equals;
        return true;
      }
      return false;
    }
    return (cell ?? null) === value;
  };

  const armMatches = (arm: Record<string, any>, row: Record<string, any>) =>
    Object.entries(arm).every(([key, value]) => valueMatches(value, row[key]));

  const whereMatches = (where: Record<string, any>, row: Record<string, any>): boolean =>
    Object.entries(where ?? {}).every(([key, value]) => {
      if (key === "AND") return (value as any[]).every((clause) => whereMatches(clause, row));
      if (key === "OR") return (value as any[]).some((arm) => armMatches(arm, row));
      return valueMatches(value, row[key]);
    });

  const answerFromStore = (args: any) =>
    store
      .filter((row) => whereMatches(args?.where, row))
      .map((row) => ({ orderId: row.orderId, state: row.state }));

  beforeEach(() => {
    store = [];
    db.chargeback_disputes.findMany.mockImplementation(async (args: any) => answerFromStore(args));
    db.chargeback_disputes.updateMany.mockImplementation(async (args: any) => {
      const matched = store.filter((row) => whereMatches(args?.where, row));
      for (const row of matched) Object.assign(row, args.data);
      return { count: matched.length };
    });
    db.chargeback_disputes.create.mockImplementation(async (args: any) => {
      if (store.some((row) => keyOf(row) === keyOf(args.data))) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      }
      store.push({ ...args.data });
      return args.data;
    });
    db.chargeback_disputes.deleteMany.mockImplementation(async (args: any) => {
      const doomed = store.filter((row) => whereMatches(args?.where, row));
      store = store.filter((row) => !whereMatches(args?.where, row));
      return { count: doomed.length };
    });
    db.chargeback_disputes.findFirst.mockImplementation(async (args: any) => {
      const row = store.find((entry) => whereMatches(args?.where, entry));
      return row ? { state: row.state } : null;
    });
  });

  const closed = (status: string, eventId: string) =>
    run(
      "charge.dispute.closed",
      { id: "dp_1", payment_intent: "pi_1", status, amount: 25000, currency: "egp" },
      eventId,
    );

  it("applies one of them and refuses the other, whichever of the two lands first", async () => {
    // Both reads answer the record as it was before either write: the interleaving that
    // used to apply both decisions.
    let reads = 0;
    let openBoth: () => void = () => {};
    const bothRead = new Promise<void>((resolve) => {
      openBoth = resolve;
    });
    db.chargeback_disputes.findMany.mockImplementation(async (args: any) => {
      const answer = answerFromStore(args);
      reads += 1;
      if (reads === 2) openBoth();
      if (reads <= 2) await bothRead;
      return answer;
    });

    await Promise.all([closed("lost", "evt_lost"), closed("won", "evt_won")]);

    // One decision reached the orders - the stamp and the refund-state write of one event,
    // not both - and one reached the record.
    // The stamp and the refund-state write of the decision that landed, plus the loss id named on
    // the order it belongs to (row 2054). One decision still reaches the orders, not both.
    expect(db.orders.updateMany).toHaveBeenCalledTimes(3);
    expect(store).toHaveLength(1);
    expect(["lost", "won"]).toContain(store[0].state);
    // The wallet was synced for the decision that landed, and only that one.
    expect(syncSellerLedgerQuietly).toHaveBeenCalledTimes(1);
    // The other event wrote nothing, said so where a person can find it, and is on the
    // queue under its own id.
    const refusals = (logger.error as jest.Mock).mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("landed between the read and the write"));
    expect(refusals).toHaveLength(1);
    const loser = store[0].state === "won" ? "evt_lost" : "evt_won";
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      loser,
      expect.stringContaining("dispute-closed-overtaken"),
    );
  });

  it("refuses a close whose row moved between the read and the write, and writes nothing", async () => {
    // The read answers "open", which is what the record said when this event looked, and
    // the row already says "lost" by the time the claim is written: the other decision
    // landed in that window. The read alone could not see it.
    store = [{ orderId: "o1", disputeId: "dp_1", state: "lost" }];
    let reads = 0;
    db.chargeback_disputes.findMany.mockImplementation(async (args: any) => {
      reads += 1;
      return reads === 1 ? [{ orderId: "o1", state: "open" }] : answerFromStore(args);
    });

    const { res } = await closed("won", "evt_won");

    // The claim is the assertion that carries the fix: it asks for the state the read saw.
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledWith({
      where: { disputeId: "dp_1", orderId: "o1", state: "open" },
      data: expect.objectContaining({ state: "won" }),
    });
    // Nothing on the order moved, and the decision that had already landed stands.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(syncSellerLedgerQuietly).not.toHaveBeenCalled();
    expect(store[0].state).toBe("lost");
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("landed between the read and the write"),
    );
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_won", "needs-reconciliation", "EX", 86400);
    // Row 1597: its own kind, because the queue prints a kind as "Why it is queued:" and
    // "overtaken" is a different thing to check than "the record contradicted the event".
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_won",
      expect.stringContaining("dispute-closed-overtaken"),
    );
    expect(cache.hset).not.toHaveBeenCalledWith(
      expect.any(String),
      "evt_won",
      expect.stringContaining("dispute-closed-contradiction"),
    );
  });

  it("puts back what it had claimed when a second order's row moved, so no half close is left", async () => {
    // Two orders on the payment are two documents, and Mongo gives no atomic write across
    // them: the claim lands on the first and loses on the second. This file's own rule is
    // that half a close is worse than none, so the first row goes back to what the read saw
    // and the orders are never touched.
    db.orders.findMany.mockResolvedValue([order, { ...order, id: "o2" }]);
    store = [
      { orderId: "o1", disputeId: "dp_1", state: "open" },
      { orderId: "o2", disputeId: "dp_1", state: "open" },
    ];
    let reads = 0;
    db.chargeback_disputes.findMany.mockImplementation(async (args: any) => {
      reads += 1;
      const answer = answerFromStore(args);
      // The other decision lands on the second order after this event has read both rows.
      if (reads === 1) store[1].state = "lost";
      return answer;
    });

    const { res } = await closed("won", "evt_won");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(syncSellerLedgerQuietly).not.toHaveBeenCalled();
    // The first row was claimed and put back; the second keeps the decision that landed.
    expect(store.find((row) => row.orderId === "o1")?.state).toBe("open");
    expect(store.find((row) => row.orderId === "o2")?.state).toBe("lost");
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("landed between the read and the write"),
    );
  });

  it("records the close on the queue when a write throws after the decision, so a retry that never comes is still visible", async () => {
    // The decision is committed before the order writes it decides, and the queue reads the
    // ORDERS: an order this arm never stamped is not in it. Stripe redelivers a 500 in most
    // cases, but a close whose retry never came would otherwise leave a decided row, orders
    // that were never touched, and nothing a person can see.
    db.orders.updateMany.mockRejectedValueOnce(new Error("orders write failed"));

    const { next } = await closed("lost", "evt_lost");

    // The error still goes back untouched, so the handler answers 500 and Stripe retries.
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: "orders write failed" }),
    );
    // The decision is the row that exists: a close that was decided and not applied, which is
    // a different fact from a close that never happened.
    expect(store).toHaveLength(1);
    expect(store[0].state).toBe("lost");
    // And the failure is on the queue under a kind of its own, not under either refusal's,
    // because the thing to check is neither a contradiction nor a race.
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_lost",
      expect.stringContaining("dispute-closed-writes-failed"),
    );
    // The marker says the decision is still unapplied, which is the half a hard crash
    // leaves behind: the queue entry above needs a catch to run, and a SIGKILL has none.
    // A decided row carrying null is what the sweep reads (utils/chargeback-writes-sweep.ts).
    expect(store[0].ordersWrittenAt).toBeNull();
    expect("ordersWrittenAt" in store[0]).toBe(true);
  });

  it("keeps the failure that brought it there when the queue itself is down", async () => {
    // The queue entry is written on the way out of a failure, so it can fail too, and the
    // error Stripe has to see is still the order write that failed: a queue error thrown in
    // its place answers with something the provider cannot retry, and the close is then lost
    // in a different way from the one this whole path exists to make visible.
    db.orders.updateMany.mockRejectedValueOnce(new Error("orders write failed"));
    cache.hset.mockRejectedValueOnce(new Error("queue is down"));

    const { next } = await closed("lost", "evt_lost");

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ message: "orders write failed" }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("the reconciliation queue would not take the record"),
    );
  });

  it("commits the marker in the same write that commits the decision", async () => {
    store = [{ orderId: "o1", disputeId: "dp_1", state: "open" }];

    await closed("lost", "evt_lost");

    // Not a second write a crash can fall between: the claim that writes the decision writes
    // the pending marker in the same update, so a row cannot say "decided" without also
    // saying "not applied yet".
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledWith({
      where: { disputeId: "dp_1", orderId: "o1", state: "open" },
      data: expect.objectContaining({ state: "lost", ordersWrittenAt: null }),
    });
  });

  it("marks the decision written only after the order writes have landed", async () => {
    store = [{ orderId: "o1", disputeId: "dp_1", state: "open" }];

    await closed("lost", "evt_lost");

    expect(store[0].ordersWrittenAt).toBeInstanceOf(Date);
    // Order, not presence: a marker written before the order writes would hide the decision
    // from the sweep, which is the one failure it exists to catch.
    const markerAt = db.chargeback_disputes.updateMany.mock.calls.findIndex(
      (call: any[]) => call[0]?.data && call[0].data.ordersWrittenAt instanceof Date,
    );
    expect(markerAt).toBeGreaterThan(-1);
    const markerOrder = db.chargeback_disputes.updateMany.mock.invocationCallOrder[markerAt];
    const lastOrderWrite = Math.max(...db.orders.updateMany.mock.invocationCallOrder);
    expect(markerOrder).toBeGreaterThan(lastOrderWrite);
  });

  it("puts the marker back when it has to undo the claim, so a decision still waiting stays visible", async () => {
    db.orders.findMany.mockResolvedValue([order, { ...order, id: "o2" }]);
    store = [
      { orderId: "o1", disputeId: "dp_1", state: "open" },
      { orderId: "o2", disputeId: "dp_1", state: "open" },
    ];
    let reads = 0;
    db.chargeback_disputes.findMany.mockImplementation(async (args: any) => {
      reads += 1;
      const answer = answerFromStore(args);
      if (reads === 1) store[1].state = "lost";
      return answer;
    });

    await closed("won", "evt_won");

    // The row the claim put back is not a decision again - it reads "open" - but its marker
    // is pending rather than gone. Erasing it would leave the row indistinguishable from one
    // decided before the column existed, which is the set the sweep counts and never repairs.
    const first = store.find((row) => row.orderId === "o1")!;
    expect(first.state).toBe("open");
    expect(first.ordersWrittenAt).toBeNull();
    expect("ordersWrittenAt" in first).toBe(true);
  });
});

// Row 1455's own sentence: a reinstatement is read as a win because "the wallet sync credits
// back the debit the loss wrote". That credit is planned from the dispute row - the ledger
// takes only a dispute whose state is "won" (seller-ledger-write.ts:685) - so the row has to
// say won. The order side of the arm was written; the row was not.
describe("charge.dispute.funds_reinstated records the win on the row", () => {
  let rows: Array<Record<string, any>>;
  const rowFor = (orderId: string) => rows.find((row) => row.orderId === orderId && row.disputeId === "dp_1");

  beforeEach(() => {
    rows = [];
    // The upsert, modelled as the store does it: create when there is no row, otherwise
    // apply exactly the update the handler passed. Nothing here invents a field.
    db.chargeback_disputes.upsert.mockImplementation(async ({ where, create, update }: any) => {
      const key = where.orderId_disputeId;
      const row = rows.find((r) => r.orderId === key.orderId && r.disputeId === key.disputeId);
      if (!row) {
        rows.push({ ...create });
        return create;
      }
      Object.assign(row, update);
      return row;
    });
  });

  it("leaves the row reading won, which is what the credit loop reads", async () => {
    // What created-then-closed(lost) leaves behind.
    rows.push({ orderId: "o1", disputeId: "dp_1", state: "lost", providerAmountMinor: 25000 });

    await run("charge.dispute.funds_reinstated", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
      currency: "egp",
    });

    expect(rowFor("o1")?.state).toBe("won");
  });

  it("still records the win when the row has not been created yet", async () => {
    // The one path that already wrote "won": a dispute whose created event never arrived.
    await run("charge.dispute.funds_reinstated", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
      currency: "egp",
    });

    expect(rowFor("o1")?.state).toBe("won");
  });
});

// The decision, on the order's own log.
//
// A closed event used to move the columns and record nothing on the order itself: the fold
// had a chargeback_lost and a chargeback_won arm and no writer reached either, so an order's
// page could say "disputed" while its log said nothing about how that ended. The write that
// applies a decision now records it, and it records it in the same transaction as the claim -
// an event exists only where the claim matched, so a close can leave work undone but cannot
// record work it did not do.
describe("the decision on the order's own log", () => {
  it("records the loss on the order, keyed on the dispute", async () => {
    await run("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_1", status: "lost", amount: 25000, currency: "egp" });

    const events = db.order_events.create.mock.calls.map((call: any[]) => call[0].data);
    const lost = events.find((event: any) => event.kind === "chargeback_lost");
    expect(lost).toBeDefined();
    expect(lost).toMatchObject({ orderId: "o1", actorType: "provider" });
    // The key is the dispute, so a redelivered close finds its own row and moves nothing.
    expect(lost.idempotencyKey).toBe("chargeback_lost:o1:dispute:dp_1");
    // The figure the loss carries is the provider's, in minor units.
    expect(lost.data).toMatchObject({ disputeId: "dp_1", amountMinor: 25000 });
  });

  it("records the win on a row that was still disputed, which this case has to seed", async () => {
    // Synthetic, and this is why: a win's claim only matches an order still reading
    // "disputed", and the only thing that leaves a row in that state is the created event's
    // own write, which this spec drives through a mocked updateMany. So the row the real
    // sequence would have produced is seeded here rather than produced. The claim's
    // conditions themselves are pinned against the rows they match above; what this case adds
    // is that the win arm reaches the log with the kind a reader expects, which no other case
    // covers - the fold's chargeback_won arm had no writer before this cut.
    db.orders.findMany.mockResolvedValue([
      {
        ...order,
        refundStatus: "disputed",
        chargebackDisputeId: "dp_1",
        reconciliationKind: "dispute",
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      },
    ]);

    await run("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_1", status: "won", amount: 25000, currency: "egp" });

    const events = db.order_events.create.mock.calls.map((call: any[]) => call[0].data);
    const won = events.find((event: any) => event.kind === "chargeback_won");
    expect(won).toBeDefined();
    expect(won.idempotencyKey).toBe("chargeback_won:o1:dispute:dp_1");
    expect(won).toMatchObject({ orderId: "o1", actorType: "provider" });
    // And the snapshot the claim wrote is the fold's answer for a win, not the state it read.
    const claim = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args.data?.stateProjection && "refundStatus" in args.data);
    expect(claim.data.stateProjection).toMatchObject({ moneyState: "paid" });
  });

  it("records nothing when the claim did not match", async () => {
    // The invariant the shape exists for. The row is already refunded, so the claim misses;
    // a log entry written anyway would say the dispute was lost over an order that never took
    // the state, and the replay check would agree with it, because the fold reads the log.
    db.orders.findMany.mockResolvedValue([{ ...order, refundStatus: "refunded" }]);
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await run("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_1", status: "lost", amount: 25000, currency: "egp" });

    const kinds = db.order_events.create.mock.calls.map((call: any[]) => call[0].data.kind);
    expect(kinds).not.toContain("chargeback_lost");
  });
});

describe("chargeback_opened on the order's own log", () => {
  it("records the open once, keyed by the dispute", async () => {
    await run("charge.dispute.created", { id: "dp_9", payment_intent: "pi_1", amount: 25000, currency: "egp" });

    const events = db.order_events.create.mock.calls.map((call: any[]) => call[0].data);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "chargeback_opened", actorType: "provider" });
    // The key names the dispute: a dispute opens once, and this event is redelivered.
    expect(events[0].idempotencyKey).toContain("dispute:dp_9");
  });

  it("moves the order's state in the same write as its version", async () => {
    // The fold's chargeback_opened arm answers moneyState "disputed". Until this write
    // nothing in the tree could reach that arm, so the state existed in the type and never
    // on a row. The snapshot proves the event reached the fold.
    await run("charge.dispute.created", { id: "dp_9", payment_intent: "pi_1", amount: 25000, currency: "egp" });

    const claim = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args.data?.stateProjection);
    expect(claim.data.stateProjection).toMatchObject({ moneyState: "disputed", version: 2 });
    // The version is moved by the server in its own statement now, so the claim no longer carries
    // it; the number the event took is the projection's own version, asserted above. This is the
    // positive control for the filter below: one order, one version move.
    expect(claim.data.stateVersion).toBeUndefined();
    expect(
      db.$runCommandRaw.mock.calls
        .map((call: any[]) => call[0])
        .filter((command: any) => command?.findAndModify === "orders"),
    ).toHaveLength(1);
  });

  it("writes nothing on a redelivery of the same dispute", async () => {
    // The courtesy read finds the row the first delivery wrote, which is what stops a fold
    // seeing two opens for one dispute.
    db.order_events.findUnique.mockResolvedValue({ seq: 2 });

    await run("charge.dispute.created", { id: "dp_9", payment_intent: "pi_1", amount: 25000, currency: "egp" });

    expect(db.order_events.create).not.toHaveBeenCalled();
  });
});

// Row 1636. The re-open itself has its own spec; what nothing covered was the call site - the
// arm in orders.ts that decides whether it runs at all. Deleting that arm, or dropping the
// `reinstated` half of its condition, left every chargeback suite green, so the cut was
// unverified at the one point where it acts.
describe("a reinstatement re-opens the refund obligation the loss stranded (row 1636)", () => {
  // A pending order with a session, which is what the drain can close: the arm's own
  // eligibility read has to admit it, or these cases would pass on an empty list rather than
  // on the arm.
  const pendingOrder = {
    id: "o1",
    total: 250,
    status: "pending_payment",
    refundStatus: null,
    sessionId: "cs_1",
    shop: { sellerId: "seller-1" },
  };

  const claim = () => db.refund_obligations.updateMany.mock.calls.map((call: any) => call[0]);

  it("claims the drained obligation row, holds it, and records the dispute that re-opened it", async () => {
    db.orders.findMany.mockResolvedValue([pendingOrder]);

    await run("charge.dispute.funds_reinstated", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
      currency: "egp",
    });

    const claims = claim();
    expect(claims).toHaveLength(1);
    expect(claims[0].where).toMatchObject({ sessionId: "cs_1", status: "drained" });
    expect(claims[0].data).toMatchObject({
      status: "held",
      reopenedByDisputeIds: { push: "dp_1" },
    });
    expect(claims[0].data.reopenedAt).toBeInstanceOf(Date);
  });

  it("does not re-open anything on a loss, even with an order the drain's own criteria admit", async () => {
    // The row here is left as the read returns it, so the order still looks closeable when the
    // loss is applied. That is deliberate: it makes the case about the arm's `reinstated`
    // condition rather than about the store. In a real store the loss also writes
    // refundStatus "disputed", which refundCloseable does not admit - a second defence, and
    // the reason this one has to be pinned here or it is untested.
    db.orders.findMany.mockResolvedValue([pendingOrder]);

    await run("charge.dispute.closed", {
      id: "dp_1",
      payment_intent: "pi_1",
      status: "lost",
      amount: 25000,
    });

    expect(claim()).toHaveLength(0);
    // And the arm did not even reach the eligibility read: no second orders read carrying the
    // drain's own status filter, which is the first thing the re-open does.
    const eligibilityReads = db.orders.findMany.mock.calls.filter((call: any[]) =>
      JSON.stringify(call[0]?.where ?? {}).includes("pending_payment"),
    );
    expect(eligibilityReads).toHaveLength(0);
  });
});

// A failure path that turns a fault into a silently dropped money record. The queue is the
// only thing that re-reads a payment after the webhook answers, and the marker is the only
// thing that answers Stripe's retry as a duplicate - so the order the two are written in
// decides whether a failure is retried or lost, and a caught record failure decides whether
// anyone is ever asked again.
describe("the queue record before the marker, and the failures that used to be swallowed", () => {
  const paid = (intent: Record<string, any>, eventId: string) =>
    run("payment_intent.succeeded", intent, eventId);

  const noSession = { id: "pi_n1", metadata: {} };

  // The overtaken branch is the one whose swap was made and never pinned: reverting it reds
  // no case, because every case there asserts the record and the marker both happen, and a
  // marker written first still satisfies both.
  it("writes no marker on the overtaken branch when the record is refused", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([{ orderId: "o1", state: "open" }]);
    // The claim writes over the state the read saw, and nothing matches: another decision
    // landed between the read and the write.
    db.chargeback_disputes.updateMany.mockResolvedValue({ count: 0 });
    // The queue's own read faults, which is the one failure its writer refuses on.
    cache.hget.mockRejectedValueOnce(new Error("Connection is closed."));

    const { next } = await run(
      "charge.dispute.closed",
      { id: "dp_1", payment_intent: "pi_1", status: "won", amount: 25000, currency: "egp" },
      "evt_ov",
    );

    // The refusal branch was reached, so the case is about the branch it names.
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("landed between the read and the write"),
    );
    expect(next).toHaveBeenCalled();
    // And the marker is not written: it is what answers the retry as a duplicate, and the
    // record it stands for does not exist.
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_ov", "needs-reconciliation", "EX", 86400);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("does not swallow a refused queue record on a payment with no session to attach it to", async () => {
    cache.hget.mockRejectedValueOnce(new Error("Connection is closed."));

    const { res, next } = await paid(noSession, "evt_n1");

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("carries no sessionId"));
    // Handed on, not answered: the throw is what makes Stripe deliver the event again.
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_n1", "needs-reconciliation", "EX", 86400);
  });

  it("reaches the work on the redelivery instead of answering it as a duplicate", async () => {
    // A real cache, because the redelivery is judged by it: the handler claims the event with
    // SET NX and releases the claim if it throws, so a double that always answers "OK" cannot
    // tell a delivery that marked the event answered from one that did not.
    const answered = new Map<string, string>();
    cache.set.mockImplementation(async (key: string, value: string, ...rest: any[]) => {
      if (rest.includes("NX") && answered.has(key)) return null;
      answered.set(key, value);
      return "OK";
    });
    cache.get.mockImplementation(async (key: string) => answered.get(key) ?? null);
    cache.eval.mockImplementation(async (_script: any, _n: any, key: string, value: string) => {
      if (answered.get(key) === value) answered.delete(key);
      return 1;
    });
    cache.hget.mockRejectedValueOnce(new Error("Connection is closed."));
    await paid(noSession, "evt_n1");
    cache.hset.mockClear();

    const { res, next } = await paid(noSession, "evt_n1");

    // Not a duplicate: the refusal is reached, recorded, and only then is the event answered.
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_n1",
      expect.stringContaining("paid intent with no"),
    );
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_n1", "needs-reconciliation", "EX", 86400);
  });

  it("does not swallow a refused queue record on a second charge for a paid session", async () => {
    // The pending half of the session is empty, and the session holds an order paid by a
    // different intent: a second charge with no order behind it.
    db.orders.findMany.mockImplementation(async (args: any) =>
      args?.where?.status
        ? []
        : [
            {
              id: "o1",
              paymentIntentId: "pi_first",
              status: "Paid",
              refundStatus: null,
              refundedMinor: 0,
              refundOwedMinor: 0,
              chargebackLostAt: null,
              chargebackLostMinor: 0,
            },
          ],
    );
    cache.hget.mockRejectedValueOnce(new Error("Connection is closed."));

    const { res, next } = await paid(
      { id: "pi_second", metadata: { sessionId: "cs_1", userId: "u1" } },
      "evt_n2",
    );

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Second paid intent pi_second for session cs_1"),
    );
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(cache.set).not.toHaveBeenCalledWith("stripe-event:evt_n2", "needs-reconciliation", "EX", 86400);
  });

  it("records the claim it could not release, because the retry it relies on will not come", async () => {
    db.orders.updateMany.mockRejectedValueOnce(new Error("orders write failed"));
    cache.eval.mockRejectedValueOnce(new Error("redis is down"));

    const { next } = await run(
      "charge.dispute.closed",
      { id: "dp_1", payment_intent: "pi_1", status: "lost", amount: 25000, currency: "egp" },
      "evt_rel",
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "orders write failed" }));
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_rel",
      expect.stringContaining("dispute-closed-writes-failed"),
    );
    expect(cache.hset).toHaveBeenCalledWith(
      expect.any(String),
      "evt_rel",
      expect.stringContaining("claim-release-failed"),
    );
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("answered as a duplicate"));
  });

  it("says nothing else will ask when a claim it could not release has no record to sit on", async () => {
    // No decided row is waiting, so the catch has no record to write: the event's work is
    // gone and the log is the only place that says so. It has to say it.
    cache.hget.mockRejectedValueOnce(new Error("Connection is closed."));
    cache.eval.mockRejectedValueOnce(new Error("redis is down"));

    const { next } = await paid(noSession, "evt_n3");

    expect(next).toHaveBeenCalled();
    expect(cache.hset).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("nothing else asks about this event again"),
    );
  });
});
