import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
// Row 1599: a lost-chargeback close whose compare-and-set misses must not commit the
// writes it made before the miss.
//
// The close re-arms the hand-refund notice (`refundNotifiedAt: null`) inside the same
// interactive transaction that later clears the stamp, and both miss arms used to
// `return` from that callback. A return from an interactive transaction commits what it
// wrote, so the notice was cleared, the row stayed in the queue, and the 409 said
// "nothing was written" over a row that had just been changed.
//
// The race is two milliseconds wide and was seen twice in one sweep, so these cases do
// not try to time it: the transaction handle answers the reads and writes by predicate,
// which is the same thing as the row moving between two statements, and it commits or
// discards what was written exactly as Prisma does.
jest.mock("@packages/libs/prisma", () => {
  const db: any = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    // The recompute reads the seller ledger for the disputes the order names (row 2054).
    ledger_entries: { findMany: jest.fn(async () => []) , findFirst: jest.fn(async () => null) },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    chargeback_disputes: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    order_cases: { count: jest.fn().mockResolvedValue(0) },
  };
  db.$transaction = jest.fn();
  return { __esModule: true, default: db };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));
const refundStateAtProvider = jest.fn();
const disputeStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  disputeStateAtProvider: (...a: any[]) => disputeStateAtProvider(...a),
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn().mockResolvedValue({ written: [], dropped: null, refusals: [] }),
}));

import prisma from "@packages/libs/prisma";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";

const db = prisma as any;
const ORDER_ID = "507f1f77bcf86cd799439011";
const STAMP = new Date("2026-12-06T08:00:00.000Z");
const NOTIFIED = new Date("2026-12-07T09:00:00.000Z");

// The sentence the close answers a miss with. It names the guard's terms and claims only
// what a miss proves, because a miss can mean any of the four moved.
const MOVED_ON =
  "This order no longer matches the reconciliation row this close read: its status, its stamp or the refund it records moved since it was read, so nothing on the order was changed - the loss was not recorded, the refund it would have cancelled was left alone and the hand-refund notice was not cleared. Reload the queue before acting again.";

const row = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  status: "Paid",
  shopId: "shop-1",
  userId: "buyer-1",
  isDeleted: false,
  total: 487,
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  refundStatus: "manual_pending",
  refundedMinor: 0,
  refundNotifiedAt: NOTIFIED,
  refundOwedMinor: null,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  needsReconciliationAt: STAMP,
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  stateVersion: 0,
  stateProjection: null,
  ...over,
});

// What the transaction wrote, in order, and what survived the commit. A throw discards the
// first and leaves the second empty, which is the fact these cases assert on.
let attempted: Array<{ model: string; args: any }> = [];
let committed: Array<{ model: string; args: any }> = [];
let txRow: any = null;
let countAnswer: (args: any) => number = () => 1;
let updateAnswer: (args: any) => { count: number } = () => ({ count: 1 });

const makeTx = () => {
  const write = (model: string, args: any) => {
    attempted.push({ model, args });
  };
  return asTransactionHandle({
    // The order's version move is a raw command on the transaction handle, like the rest of
    // this close's writes.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    // The close names the dispute it records and recomputes the figure from the ledger (row 2054); this
    // handle carries the read, so a miss here is the close's own refusal and not a missing model.
    // The named disputes' debits, and - on a row that names none - the order's own legacy debit,
    // which is the figure the close writes rather than the request's.
    // The named disputes' debits, and - on a row that names none - the order's own legacy debit,
    // which is the figure the close writes: the ledger's capped debit, not the request's number.
    // The sync is mocked out here, so this read is the only thing standing in for it.
    ledger_entries: {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => ({ amountMinor: 48700, direction: "debit" })),
    },
    orders: {
      findUnique: jest.fn(async () => txRow),
      count: jest.fn(async (args: any) => {
        const n = countAnswer(args);
        attempted.push({ model: "orders.count", args });
        return n;
      }),
      updateMany: jest.fn(async (args: any) => {
        write("orders.updateMany", args);
        return updateAnswer(args);
      }),
    },
    order_events: db.order_events,
    chargeback_disputes: db.chargeback_disputes,
    audit_logs: db.audit_logs,
    order_cases: db.order_cases,
  });
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (order: any, body: Record<string, any> = {}) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await closeLostChargeback(
    { params: { orderId: ORDER_ID }, body: { reason: "Stripe shows the dispute closed as lost", amountMinor: 48700, ...body }, user: { id: "admin-1", role: "admin" }, requestId: "req-1" } as any,
    res,
    next,
  );
  return { res, next };
};

const statusOf = (res: any) => (res.status.mock.calls.length ? res.status.mock.calls[0][0] : null);
const bodyOf = (res: any) => (res.json.mock.calls.length ? res.json.mock.calls[0][0] : null);
const messageOf = (res: any) => String(bodyOf(res)?.message ?? "");
const rearmWrite = () => attempted.find((w) => w.args?.data && "refundNotifiedAt" in w.args.data);
const lossWrite = () => attempted.find((w) => w.args?.data && "chargebackLostMinor" in w.args.data);

beforeEach(() => {
  jest.clearAllMocks();
  attempted = [];
  committed = [];
  txRow = null;
  countAnswer = () => 1;
  updateAnswer = () => ({ count: 1 });
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.order_cases.count.mockResolvedValue(0);
  db.chargeback_disputes.findFirst.mockResolvedValue(null);
  db.chargeback_disputes.updateMany.mockResolvedValue({ count: 1 });
  refundStateAtProvider.mockReset();
  disputeStateAtProvider.mockReset();
  // The transaction: run the callback against the handle, and only apply what it wrote if
  // the callback resolved. A rejection leaves `committed` empty, which is a rollback.
  db.$transaction.mockImplementation(async (fn: any) => {
    const result = await fn(makeTx());
    committed = attempted.slice();
    return result;
  });
});

describe("a lost-chargeback close whose compare-and-set misses", () => {
  it("rolls the notice re-arm back when the loss write matches nothing, and answers the 409", async () => {
    // The row is holding a hand-refund notice and no settled base, so nothing is released:
    // the re-arm is the only write before the loss, and the loss is the one that misses.
    updateAnswer = (args) => ("chargebackLostMinor" in (args.data ?? {}) ? { count: 0 } : { count: 1 });

    const { res, next } = await call(row());

    expect(statusOf(res)).toBe(409);
    expect(messageOf(res)).toBe(MOVED_ON);
    expect(next).not.toHaveBeenCalled();
    // The re-arm ran first: that ordering is what made the old return a committed change.
    expect(rearmWrite()?.args.data).toEqual({ refundNotifiedAt: null });
    // And it did not survive: the transaction was rejected, so nothing it wrote landed.
    expect(committed).toEqual([]);
  });

  it("rolls the notice re-arm back when the release pre-check matches nothing", async () => {
    // A reservation with a settled base, so the close releases before it writes: the miss
    // is on the guard it asks as a read first, and the re-arm is already written.
    //
    // The committed figure is part of the fixture because the release is priced from it: this
    // case used to seed a cap with nothing committed behind it, which released nothing before
    // this change either - the writer refused `nothing_to_release` - and the pre-check it
    // reached only ever ran because the release was priced from the cap.
    countAnswer = () => 0;
    txRow = row({
      refundedMinor: 48700,
      refundOwedMinor: 48700,
      refundSettledBaseMinor: 48700,
      refundSettledMinor: 0,
    });

    const { res, next } = await call(
      row({
        refundedMinor: 48700,
        refundOwedMinor: 48700,
        refundSettledBaseMinor: 48700,
        refundSettledMinor: 0,
      }),
    );

    expect(statusOf(res)).toBe(409);
    expect(messageOf(res)).toBe(MOVED_ON);
    expect(next).not.toHaveBeenCalled();
    expect(rearmWrite()?.args.data).toEqual({ refundNotifiedAt: null });
    expect(committed).toEqual([]);
  });

  it("commits the re-arm and the loss on a close that does not miss", async () => {
    // The control: the same fixture and the same harness, with every write landing. Without
    // this the two cases above would pass on a harness that never commits anything.
    const { res, next } = await call(row());

    expect(next).not.toHaveBeenCalled();
    expect(statusOf(res)).toBe(200);
    expect(committed.some((w) => w.args?.data && "refundNotifiedAt" in w.args.data)).toBe(true);
    expect(committed.some((w) => w.args?.data && "chargebackLostMinor" in w.args.data)).toBe(true);
    expect(lossWrite()?.args.data.chargebackLostMinor).toBe(48700);
  });

  it("answers the moved-on 409 when the disputed status it clears has already changed", async () => {
    // The clear is scoped to `refundStatus: "disputed"`, so a miss can only mean the status moved
    // off it: another writer decided something about this order's refund. That is the row moving,
    // and the marker names it. The arm used to answer a 500 on the reading that the truth was "it
    // could not be cleared" - but a miss on a status clause is a status that changed.
    updateAnswer = (args) => {
      const data = args.data ?? {};
      if ("refundStatus" in data && data.refundStatus === null && !("chargebackLostMinor" in data)) {
        return { count: 0 };
      }
      return { count: 1 };
    };

    const { res, next } = await call(row({ refundStatus: "disputed" }));

    expect(statusOf(res)).toBe(409);
    expect(messageOf(res)).toBe(MOVED_ON);
    expect(next).not.toHaveBeenCalled();
    expect(committed).toEqual([]);
  });

  it("answers the moved-on 409 when the notice re-arm finds the refund status already changed", async () => {
    // The re-arm is scoped to `manual_pending` and then re-reads the status to decide whether the
    // miss is benign. Here it is not: the row is no longer holding the hand refund this close read,
    // which is the arm the live harness reached. Nothing was written - the throw rejects the
    // transaction - so the person can be told to reload instead of handed a 500.
    updateAnswer = (args) => ("refundNotifiedAt" in (args.data ?? {}) ? { count: 0 } : { count: 1 });
    txRow = { refundStatus: "refunded" };

    const { res, next } = await call(row());

    expect(statusOf(res)).toBe(409);
    expect(messageOf(res)).toBe(MOVED_ON);
    expect(next).not.toHaveBeenCalled();
    expect(committed).toEqual([]);
    // The arm was reached rather than skipped: the re-arm is what missed.
    expect(rearmWrite()?.args.data).toEqual({ refundNotifiedAt: null });
  });

  it("answers the moved-on 409 when the release's own compare-and-set misses", async () => {
    // A reservation with a settled base, so the close releases before it writes, and the release's
    // guarded decrement is the write that misses. Its refusal names the refund status it saw; this
    // route answers the one sentence for every arm where the row moved.
    countAnswer = () => 1;
    txRow = row({ refundedMinor: 48700, refundStatus: "manual_pending", refundOwedMinor: 48700, refundSettledBaseMinor: 48700, refundSettledMinor: 0 });
    updateAnswer = (args) => ("refundedMinor" in (args.data ?? {}) ? { count: 0 } : { count: 1 });

    const { res, next } = await call(row({ refundOwedMinor: 48700, refundSettledBaseMinor: 48700, refundSettledMinor: 0 }));

    expect(statusOf(res)).toBe(409);
    expect(messageOf(res)).toBe(MOVED_ON);
    expect(next).not.toHaveBeenCalled();
    expect(committed).toEqual([]);
    // The arm was reached: the release's own decrement is the write that missed.
    expect(attempted.some((w) => "refundedMinor" in (w.args?.data ?? {}))).toBe(true);
  });

  it("still sends a miss on the dispute record to next(error)", async () => {
    // Row 1281's write: the loss has to land on the dispute row it belongs to. A miss there is a
    // record that is gone, not this order's status, stamp or refund moving, so the moved-on
    // sentence would be false in the part that matters and "reload and act again" would be advice
    // nobody can stand behind. This is the arm that deliberately keeps its 500.
    db.chargeback_disputes.findFirst.mockResolvedValue({ state: "lost" });
    db.chargeback_disputes.updateMany.mockResolvedValue({ count: 0 });

    const { res, next } = await call(row({ chargebackDisputeId: "dp_1", refundStatus: "disputed" }));

    expect(next).toHaveBeenCalledTimes(1);
    expect(String((next.mock.calls[0][0] as Error)?.message)).toContain("nothing was written");
    expect(statusOf(res)).not.toBe(409);
  });

  it("still sends a miss on the order's log claim to next(error)", async () => {
    // The claim is pinned to the row this transaction has just written, so a miss means the row it
    // claimed is not the row it read - a deleted or replaced order - rather than a status, stamp or
    // refund that moved under a read. That is a defect rather than a race, and it stays loud.
    updateAnswer = (args) => (args.where?.needsReconciliationAt === null ? { count: 0 } : { count: 1 });

    const { res, next } = await call(row());

    expect(next).toHaveBeenCalledTimes(1);
    expect(String((next.mock.calls[0][0] as Error)?.message)).toContain("log claim");
    expect(statusOf(res)).not.toBe(409);
    expect(committed).toEqual([]);
  });
});
