// The lost-chargeback close, on a row that is holding a hand refund as a reservation.
//
// A case decision on a cash payout records the amount it is about to send in
// `refundedMinor` with `refundStatus: "manual_pending"`, before any money moves. The
// chargeback close then writes the loss over that row, and until this spec the
// reservation stayed where it was: the order kept a refund on its books that nobody
// would ever send, and `reservedRefundHoldMinorForShop` went on holding the seller's
// share of it, because the row still answered as a live reservation. The refund queue
// excludes a row carrying a loss, so nothing else released it either.
//
// The invariant, measured here against the real `releaseRefundedMinor` and the real
// `refundStillOwedMinor` rather than against a mock's argument: after the close,
// `refundedMinor` equals `refundSettledMinor` - only money that really moved stays
// recorded as refunded - and the amount released is the still-owed part of the
// reservation, not the whole figure the decision wrote.
//
// The fixture shapes are chosen so the two possible reads disagree. A decision on a
// total larger than itself, with nothing settled: the read before the write answers the
// decision (80.00), and a read after it - with the owed figure and the settled base
// nulled - falls back to the order's total (200.00), which is more than `refundedMinor`
// carries, so the release reports nothing to release and the reservation stays. That is
// the case that reds if this ever moves to a post-write read.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";
import { expectColumnWriteRidesAnAppend } from "../helpers/column-write-rides-an-append";
import { guardSharedDouble } from "../helpers/shared-double-guard";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    // The close writes the loss onto the order's own log, in the same transaction as the
    // columns. These cases assert on the columns, so the fake answers a fresh append.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    shops: { findUnique: jest.fn() },
    // The close asks the dispute record before it asks the provider (row 2054's case carries a
    // dispute id, which is what makes it ask at all). The record says lost, so no provider read
    // decides the close.
    chargeback_disputes: {
      findFirst: jest.fn(async () => ({ state: "lost" })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    notifications: { create: jest.fn().mockResolvedValue({}) },
    // The abandoned arm's holding-cases read; these fixtures have no case rows.
    order_cases: { aggregateRaw: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    $transaction: jest.fn(),
  },
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

// The provider is asked only on the "pending" shape. The reservation shape answers
// itself, so these cases never reach it - the assertion at the bottom pins that.
const refundStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: jest.fn(async (order: any) => ({
    state: await refundStateAtProvider(order),
  })),
}));

// The ledger sync is a different concern and has its own spec. The hold reader is the
// real one, because "the hold is gone" is the thing this row is about.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write"),
  syncSellerLedgerInTransaction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";
import {
  reservedRefundHoldMinorForShop,
  syncSellerLedgerInTransaction,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import { legacyChargebackKeyOf } from "@packages/utils/seller-ledger";
import { SELLER_ENTRY } from "@packages/utils/seller-ledger";
import { CHARGEBACK_LOSS_NO_REFUND_NOTE } from "@packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";
// The guard sees standing implementations and not queued ones, and this file arms
// `notifications.create` with `mockRejectedValueOnce` at one case. A queued answer sits beside the
// base implementation, so without this reset the next case that writes a notification receives
// "mongo down" and the guard is silent - the gap the guard's header names, closed here the only way
// it can be: a reset in the file's own beforeEach.
//
// That reset is also why `notifications.create` is not in the watched list above: a member this
// beforeEach re-installs every case cannot leak, and watching it would red every case after the
// first on a fresh function identity - the false red the reviewer warned a batch would produce.
beforeEach(() => {
  const create = prisma.notifications.create as jest.Mock;
  create.mockReset();
  create.mockResolvedValue({});
  // The close reads the sync's own report to know whether the ledger owes a debit at all - the
  // figure it records is the debit the sync wrote, not the request's. These cases are about the
  // reservation, so the sync answers "nothing written, nothing refused": a row whose wallet gives
  // up nothing, which is the state the column is now cleared in.
  // These fixtures close a row whose ledger holds the loss: the sync wrote the order's chargeback
  // debit, so the figure the close reads back is that debit (200.00, the figure these cases send).
  // A row the planner debits nothing for clears the column instead, and that state has its own
  // cases in lost-chargeback-close.spec.ts.
  ledgerRows = [{ idempotencyKey: legacyChargebackKeyOf(ORDER_ID), amountMinor: 20000, direction: "debit" }];
  (syncSellerLedgerInTransaction as jest.Mock).mockResolvedValue({
    written: [legacyChargebackKeyOf(ORDER_ID)],
    dropped: null,
    refusals: [],
  });
});

// The members this file installs once, in the factory, and never puts back. Everything the
// per-case `prime` helper installs - orders.findUnique, $transaction, shops.findUnique - is set for
// every case by that helper and is therefore not watched: a member that is put back cannot leak.
guardSharedDouble("chargeback-close-reservation-release", prisma as any, [
  "order_events.findMany",
  "order_events.findUnique",
  "order_events.create",
  "audit_logs.create",
  "chargeback_disputes.findFirst",
  "chargeback_disputes.updateMany",
  "order_cases.count",
]);



const ORDER_ID = "5f2b8c1e9a7d4b0012ab34cd";
// The refusal the close answers a compare-and-set miss with. It names the guard's terms and
// claims only what a miss proves, because any of the four can be the one that moved.
const MOVED_ON =
  "This order no longer matches the reconciliation row this close read: its status, its stamp or the refund it records moved since it was read, so nothing on the order was changed - the loss was not recorded, the refund it would have cancelled was left alone and the hand-refund notice was not cleared. Reload the queue before acting again.";
const SHOP_ID = "shop-1";

type Row = Record<string, any>;

const reservationOrder = (over: Row = {}): Row => ({
  id: ORDER_ID,
  isDeleted: false,
  shopId: SHOP_ID,
  userId: "buyer-1",
  status: "Paid",
  // 200.00 charged, and a cash decision on 80.00 of it.
  total: 200,
  // The platform's cut, so the seller's earning on the order is 180.00 and a reversal
  // against it is a real figure rather than null.
  platformFeeMinor: 2000,
  platformFeeRecordedAt: new Date("2026-11-01T09:00:00Z"),
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  needsReconciliationAt: new Date("2026-11-02T10:00:00Z"),
  reconciliationKind: "dispute",
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  refundStatus: "manual_pending",
  refundOwedMinor: 8000,
  refundedMinor: 8000,
  refundSettledMinor: null,
  refundSettledBaseMinor: 0,
  refundNotifiedAt: new Date("2026-11-01T10:00:00Z"),
  ...over,
});

/** The `where` forms this close actually uses: equality, {not}, {in}, {isSet}, OR, AND. */
const matches = (where: Row, row: Row): boolean => {
  for (const [key, value] of Object.entries(where)) {
    if (key === "OR") {
      if (!(value as Row[]).some((clause) => matches(clause, row))) return false;
      continue;
    }
    // AND is here because the abandoned arm nests the marker pin in one: an absent marker
    // answers with an OR of its own, and two OR keys in one object literal are one key. A
    // double that does not model AND reads the clause as `row.AND === [...]` and reports
    // that the write matched nothing, which is a red that says the double is stale rather
    // than that the close is wrong.
    if (key === "AND") {
      if (!(value as Row[]).every((clause) => matches(clause, row))) return false;
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const operator = value as Row;
      const actual = row[key] ?? null;
      if ("not" in operator && actual === operator.not) return false;
      if ("in" in operator && !(operator.in as any[]).includes(actual)) return false;
      if ("isSet" in operator && (operator.isSet === false) !== (actual === null)) return false;
      if ("notIn" in operator && (operator.notIn as any[]).includes(actual)) return false;
      continue;
    }
    if ((row[key] ?? null) !== value) return false;
  }
  return true;
};

const apply = (data: Row, row: Row) => {
  for (const [key, value] of Object.entries(data)) {
    if (key === "updatedAt") continue;
    if (value && typeof value === "object" && "decrement" in (value as Row)) {
      const step = Number((value as Row).decrement);
      row[key] = Math.max(0, Math.round(Number(row[key] ?? 0)) - step);
      continue;
    }
    row[key] = value;
  }
};

/** The ledger debits a case wants the recompute to find. Empty by default. */
let ledgerRows: Array<{ idempotencyKey: string; amountMinor: number; direction: string }> = [];

/**
 * A transaction client backed by one mutable row, so the writes the close makes are the
 * state the assertions read. `closedMiss` makes the close's own write match nothing, the
 * way a row that moved between the read and the transaction does.
 */
const makeTx = (row: Row, options: { closedMiss?: boolean } = {}) => {
  // One store per transaction, so the version the row reports is the one the last append landed
  // on. Read by `orders.findUnique` and written by the shared double's findAndModify answer.
  const versionStore = require("../helpers/raw-command").rawCommandDouble();
  const orders = {
    // The close asks the guard as a read before it releases anything, so the double answers
    // it the way the database would: the row matches the where or it does not.
    count: jest.fn(async (args: any = {}) => (matches(args?.where ?? {}, row) ? 1 : 0)),
    findUnique: jest.fn(async (args: any = {}) => {
      // The version is the store's, not the fixture's: the append reads it, computes the next
      // number and the double answers that same number, so two appends in one transaction are
      // two different numbers rather than a refusal.
      const held: Row = { ...row, stateVersion: versionStore.versions.get(String(row.id)) ?? 0 };
      const select = args?.select;
      if (!select) return held;
      const picked: Row = {};
      for (const key of Object.keys(select)) picked[key] = held[key] ?? null;
      return picked;
    }),
    updateMany: jest.fn(async (args: any) => {
      if (options.closedMiss && "chargebackLostMinor" in (args?.data ?? {})) {
        return { count: 0 };
      }
      if (!matches(args?.where ?? {}, row)) return { count: 0 };
      apply(args?.data ?? {}, row);
      return { count: 1 };
    }),
  };
  const tx: any = {
    // The version move is a raw command on this handle, like every other write the close makes.
    // This close appends twice in one transaction - the release, then its own loss event - so the
    // row's version has to be the one the shared double last answered: with a constant, the second
    // append computed a number the store had already passed and `advanceVersion` refused it by
    // name. The store lives on `versionStore`, which `orders.findUnique` reads below.
    $runCommandRaw: versionStore,
    orders,
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    // The abandoned arm's holding-cases read, answered by the pipeline double: no case rows
    // on these fixtures, which is what makes the pooled figure attributable.
    order_cases: { aggregateRaw: caseRowsAggregateRaw([]), count: jest.fn().mockResolvedValue(0) },
    // The loss figure is recomputed from the seller ledger for the disputes the order names (row
    // 2054), so the double answers the ledger read with the debits the case declared.
    ledger_entries: {
      findMany: jest.fn(async (args: any) => {
        const wanted: string[] = args?.where?.idempotencyKey?.in ?? [];
        return ledgerRows.filter((entry: any) => wanted.includes(entry.idempotencyKey));
      }),
      // A row that names no dispute takes the debit the sync wrote, read back by its own key
      // (`order:<id>:chargeback`). These cases declare no such row, so the read answers nothing and
      // the figure the close recorded stays on the order - the same thing an order whose sync
      // planned no debit holds in production.
      findFirst: jest.fn(async (args: any) => {
        const key = args?.where?.idempotencyKey;
        if (typeof key !== "string") return null;
        return ledgerRows.find((entry: any) => entry.idempotencyKey === key) ?? null;
      }),
    },
    // The loss goes onto the order's own log in this same transaction. These cases assert
    // on the order's columns, so the fake answers a fresh append; the event's own shape is
    // pinned in chargeback-lost-event.spec.ts.
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
  };
  // Any model this case reaches that the double does not name answers a no-op write rather than
  // throwing: the case is about the loss columns, and a missing stub should not be what it measures.
  const stub = {
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async () => []),
    findUnique: jest.fn(async () => null),
    updateMany: jest.fn(async () => ({ count: 1 })),
    update: jest.fn(async () => ({})),
    create: jest.fn(async () => ({})),
    createMany: jest.fn(async () => ({ count: 0 })),
    count: jest.fn(async () => 0),
  };
  return new Proxy(tx, {
    get: (target: any, prop: string) => (prop in target ? target[prop] : stub),
  });
};

const closeOnce = async (
  order: Row,
  // `txRow` is the row the transaction's own read returns when it differs from the one the
  // outer read returned: the shape where a row moves between the two reads.
  options: { closedMiss?: boolean; body?: Row; txRow?: Row; expectThrow?: boolean } = {},
) => {
  const row = { ...order, ...(options.txRow ?? {}) };
  const tx = makeTx(row, options);
  (prisma.orders.findUnique as jest.Mock).mockResolvedValue(order);
  (prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(asTransactionHandle(tx)));
  (prisma.shops.findUnique as jest.Mock).mockResolvedValue({ sellerId: "seller-1" });
  (prisma.notifications.create as jest.Mock).mockClear();
  refundStateAtProvider.mockResolvedValue("none");

  const req: any = {
    user: { id: "admin-1", role: "admin" },
    params: { orderId: ORDER_ID },
    body: {
      reason: "The bank decided the dispute for the cardholder after review.",
      amountMinor: 20000,
      ...(options.body ?? {}),
    },
    requestId: "req-1",
  };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  const before = { ...row };
  await closeLostChargeback(req, res, next);
  // A throw inside the transaction aborts it, so the double puts the row back: the
  // assertions then read what the database would hold after the attempt, not what the
  // aborted attempt had already applied in memory. The release runs before the close's
  // own write, which is why a close that misses after it rolls back rather than commits.
  const error = (next.mock.calls[0] ?? [])[0] as Error | undefined;
  const answered = res.status.mock.calls[0]?.[0];
  // A throw inside the transaction aborts it, and so does a compare-and-set miss: the miss
  // is raised in the callback and answered as the close's own 409 after the transaction
  // rejected, so the double puts the row back for both.
  if (error || answered === 409) {
    for (const key of Object.keys(row)) delete row[key];
    Object.assign(row, before);
  }
  if (options.expectThrow) expect(error).toBeInstanceOf(Error);
  else expect(next).not.toHaveBeenCalled();
  return {
    row,
    tx,
    error,
    body: res.json.mock.calls[0]?.[0],
    status: res.status.mock.calls[0]?.[0],
  };
};

describe("the lost chargeback close, on a hand refund still held as a reservation", () => {
  it("ends the reservation and leaves only money that moved recorded as refunded", async () => {
    const { row, body, status, tx } = await closeOnce(reservationOrder());
    expect(status).toBe(200);
    // The reservation comes off in the same transaction as the event that records the money it took
    // off: the column write carries `refundedMinor` 0, the release moved 8000 off it, and the
    // `refund_released` append on the same handle carries that 8000. The figure is the claim - an
    // append that merely happened on the transaction is not this write's event.
    expectColumnWriteRidesAnAppend(tx, { figureMinor: 8000 });
    expect(row.refundStatus).toBeNull();
    expect(row.refundOwedMinor).toBeNull();
    expect(row.refundSettledBaseMinor).toBeNull();
    expect(row.refundNote).toBe(CHARGEBACK_LOSS_NO_REFUND_NOTE);
    // The reservation comes off the refunded figure, and the settled one is untouched:
    // nothing settled here, so the two agree at zero.
    expect(row.refundedMinor).toBe(0);
    expect(row.refundSettledMinor).toBeNull();
    expect(Number(row.refundedMinor ?? 0)).toBe(Number(row.refundSettledMinor ?? 0));
    // The receipt is the ordinary one: this close cancelled no queued refund, because
    // the hand refund never reached the refund queue.
    expect(body.refundAbandoned).toBeUndefined();
    // The provider was never asked: a reservation is not a pending refund.
    expect(refundStateAtProvider).not.toHaveBeenCalled();
  });

  it("matches the reservation state it read in the close's own write", async () => {
    // A hand refund that settles between the read and the transaction moves the row off
    // manual_pending, and this close must then write nothing rather than record a loss
    // over money that is still being sent. The where clause is the only thing that
    // carries that guard, so it is pinned here rather than left to the fixture.
    const { tx } = await closeOnce(reservationOrder());
    // The close's own write is the one that carries the reservation guard in its where; the write
    // that records the figure read back from the ledger carries no refund status, because by then
    // the reservation decision has already been made and written.
    const writes = (tx.orders.updateMany as jest.Mock).mock.calls
      .map((call) => call[0])
      .filter((args) => "chargebackLostMinor" in (args?.data ?? {}) && "refundStatus" in (args?.where ?? {}));
    expect(writes).toHaveLength(1);
    expect(writes[0].where.refundStatus).toBe("manual_pending");
    expect(writes[0].data.refundStatus).toBeNull();
    expect(writes[0].data.refundNote).toBe(CHARGEBACK_LOSS_NO_REFUND_NOTE);
  });

  it("matches nothing when the row moved between the read and the transaction", async () => {
    // The arm is decided on the read outside the transaction, which saw manual_pending.
    // By the time the transaction reads the row, its refund status has been cleared. The
    // close asks its own guard as a read before it releases anything, so this is the 409
    // that says there is nothing here to clear - not an error, and not a release on a
    // reservation somebody else has already dealt with.
    const { row, status, tx } = await closeOnce(reservationOrder(), {
      txRow: { refundStatus: null, refundOwedMinor: 8000, refundedMinor: 8000, refundSettledMinor: null },
    });
    expect(status).toBe(409);
    // Nothing was written on the row the transaction saw: no loss, no nulls, no note, and
    // the figure is the one the row held. The release never ran.
    expect(row.chargebackLostMinor).toBeUndefined();
    expect(row.chargebackLostAt).toBeUndefined();
    expect(row.refundNote).toBeUndefined();
    expect(row.refundedMinor).toBe(8000);
    expect(prisma.notifications.create).not.toHaveBeenCalled();
    const releaseWrites = (tx.orders.updateMany as jest.Mock).mock.calls
      .map((call) => call[0])
      .filter((args) => "refundedMinor" in (args?.data ?? {}));
    expect(releaseWrites).toHaveLength(0);
    // And the guard it asked carried the status the arm was taken on.
    const guard = (tx.orders.count as jest.Mock).mock.calls[0][0];
    expect(guard.where.refundStatus).toBe("manual_pending");
  });

  it("records the loss even when the seller's notice cannot be written", async () => {
    // The close has committed by the time the notice is attempted, and a notice that
    // throws must not turn a recorded loss into an error somebody retries: the retry
    // would find the row closed and the seller would still never hear.
    (prisma.notifications.create as jest.Mock).mockRejectedValueOnce(new Error("mongo down"));
    const { row, status } = await closeOnce(reservationOrder());
    expect(status).toBe(200);
    expect(row.refundStatus).toBeNull();
    expect(row.chargebackLostMinor).toBe(20000);
  });

  it("releases the still-owed part and keeps a partial that really settled", async () => {
    // 80.00 decided, 30.00 of it paid by hand and settled, 50.00 still to send.
    const { row, status } = await closeOnce(
      reservationOrder({ refundedMinor: 8000, refundSettledMinor: 3000 }),
    );
    expect(status).toBe(200);
    expect(row.refundedMinor).toBe(3000);
    expect(row.refundSettledMinor).toBe(3000);
    expect(row.refundSettledBaseMinor).toBeNull();
    expect(Number(row.refundedMinor ?? 0)).toBe(Number(row.refundSettledMinor ?? 0));
  });

  it("releases only what the marker says is still owed on a late decision", async () => {
    // The decision was made after 20.00 had already settled: the cap is 80.00 and the
    // base records the 20.00 that stood when it was written, so 60.00 is still owed.
    const { row } = await closeOnce(
      reservationOrder({
        // The record carries the 20.00 that had already settled as well as the 80.00 cap
        // the decision wrote, which is the shape row 1300 left behind.
        refundedMinor: 10000,
        refundSettledMinor: 2000,
        refundSettledBaseMinor: 2000,
      }),
    );
    // 80.00 released, not the 100.00 on the record: the 20.00 really went back.
    expect(row.refundedMinor).toBe(2000);
    expect(Number(row.refundedMinor ?? 0)).toBe(Number(row.refundSettledMinor ?? 0));
  });

  it("releases the commitment, not the cap, when the two were written apart", async () => {
    // 500.00 committed with a 300.00 cap, and 100.00 of it already settled when the cap was
    // written. The cap is the figure the decision was supposed to record, and on this row it
    // records less - a hand write, a row from before the reduce route guarded this arm, or a
    // writer that lowered a cap. Releasing the cap leaves 200.00 recorded as refunded money that
    // never moved, which is the invariant ten lines above the release failing on its own row;
    // releasing the commitment leaves the figure equal to what settled, which is the invariant
    // kept. The marker is the part that makes the two answers differ by more than the cap's
    // arithmetic can express: cap less settled-since-the-marker is 300.00 here, and the movement
    // this case asserts is 400.00 - the committed figure less the marker.
    const { row, status, tx } = await closeOnce(
      reservationOrder({
        refundedMinor: 50000,
        refundOwedMinor: 30000,
        refundSettledMinor: 10000,
        refundSettledBaseMinor: 10000,
      }),
    );
    expect(status).toBe(200);
    // The movement is the committed figure less the marker (50,000 - 10,000), not the cap less
    // what settled since it (30,000). The column write and the append that records it have to
    // carry the same number, so this asserts both through the helper rather than the argument one
    // of them was called with. Pricing from the cap reds here on 30000, and the row below on 20000.
    expectColumnWriteRidesAnAppend(tx, { figureMinor: 40000 });
    expect(row.refundedMinor).toBe(10000);
    expect(Number(row.refundedMinor ?? 0)).toBe(Number(row.refundSettledMinor ?? 0));
  });

  it("takes the seller's hold on the reservation down to nothing", async () => {
    // The row the close writes, read back through the hold function's own query rather
    // than through a mock's argument: what matters is whether the order still answers as
    // a live reservation after the close.
    let live = reservationOrder();
    const ledgerRow = {
      orderId: ORDER_ID,
      entryType: SELLER_ENTRY.earning,
      direction: "credit",
      amountMinor: 20000,
      availableAt: new Date(Date.now() - 60_000),
    };
    const client: any = {
      orders: {
        // The hold takes its rows from this one reply now - the typed second read is gone - so the
        // double has to answer the way a server does: the stored `_id`, plus only the keys the
        // pipeline's `$project` names. A double that answered every column whatever was asked for
        // would keep this case green with the projection reverted to `{ _id: 1 }`, and the hold
        // would then compute the seller's share from columns that never arrived and read zero -
        // the permissive direction, dressed as a pass.
        aggregateRaw: jest.fn(async ({ pipeline }: any = {}) => {
          const states = pipeline?.[0]?.$match?.refundStatus?.$in ?? [];
          if (!states.includes(live.refundStatus)) return [];
          const project = pipeline?.[1]?.$project;
          const stored: Record<string, any> = { _id: { $oid: String(live.id) }, ...live };
          if (!project || typeof project !== "object") return [stored];
          const kept: Record<string, any> = { _id: stored._id };
          for (const key of Object.keys(project)) {
            if (project[key] && key !== "_id" && key in stored) kept[key] = stored[key];
          }
          // The ledger rows the `$lookup` hangs off this order, in the encoding the raw path returns.
          // They ride on the same reply now, so the figure cannot be assembled from two reads that
          // saw different rows.
          const joined =
            String(ledgerRow.orderId) === String(live.id)
              ? [
                  {
                    orderId: { $oid: String(ledgerRow.orderId) },
                    entryType: ledgerRow.entryType,
                    direction: ledgerRow.direction,
                    amountMinor: ledgerRow.amountMinor,
                    availableAt: ledgerRow.availableAt
                      ? { $date: new Date(ledgerRow.availableAt).toISOString() }
                      : null,
                  },
                ]
              : [];
          return [{ ...kept, rows: joined }];
        }),
      },
      ledger_entries: {
        findMany: jest.fn(async () => [ledgerRow]),
        // The hold's ledger rows arrive inside the orders reply through the `$lookup` now. A second
        // raw read of the ledger is a throw, so it cannot come back as a figure quietly assembled
        // from two replies.
        aggregateRaw: jest.fn(async () => {
          throw new Error("the hold reads once; the ledger rows arrive in the orders reply");
        }),
      },
    };

    const before = await reservedRefundHoldMinorForShop(SHOP_ID, client);
    expect(before).toBeGreaterThan(0);

    const { row: closed } = await closeOnce(live);
    live = closed;

    const after = await reservedRefundHoldMinorForShop(SHOP_ID, client);
    // Both halves, because the hold comes to zero if either one happens: the row must
    // stop answering the reservation query, and the figure it was holding must come off.
    expect(live.refundStatus).toBeNull();
    expect(live.refundedMinor).toBe(0);
    expect(after).toBe(0);
  });

  it("leaves the recorded figure alone on a row with no settled-base marker", async () => {
    // 200.00 recorded, 100.00 of it settled, on a 300.00 order, and no base marker: a row
    // written before the column existed. refundStillOwedMinor answers 200.00 on this shape
    // because without the marker it caps at the order total, and 100.00 is the truth, so
    // releasing it would take the recorded figure to zero over money that moved. The
    // reservation still comes off the row, which is what releases the seller's hold.
    const { row, status } = await closeOnce(
      reservationOrder({
        total: 300,
        refundOwedMinor: 20000,
        refundedMinor: 20000,
        refundSettledMinor: 10000,
        refundSettledBaseMinor: undefined,
      }),
    );
    expect(status).toBe(200);
    // The status is NOT cleared here, and that is row 4,439: the figure stays where it was, so the
    // refund stays priced. Clearing the status on a row that still records 200.00 is what erased it
    // from every revenue reader - `netRevenueOf` subtracts only when the status says "refunded" -
    // and credited the seller for money the buyer had back. The close keeps it and stamps that the
    // provider reported no refund, which is the other half of the same fact.
    expect(row.refundStatus).toBe("refunded");
    expect(row.refundProviderSaidNoneAt).toBeInstanceOf(Date);
    expect(row.refundOwedMinor).toBeNull();
    expect(row.refundNote).toBe(CHARGEBACK_LOSS_NO_REFUND_NOTE);
    // Not corrected, and deliberately: the figure stays where it was.
    expect(row.refundedMinor).toBe(20000);
    expect(row.refundSettledMinor).toBe(10000);
  });

  it("closes as before when the order records nothing to release", async () => {
    // No refunded figure on the row at all: the release has nothing to take, reports
    // nothing_to_release, and the close still records the loss.
    const { row, status, body } = await closeOnce(
      reservationOrder({ refundedMinor: 0, refundSettledMinor: null }),
    );
    expect(status).toBe(200);
    expect(row.chargebackLostMinor).toBe(20000);
    expect(row.refundStatus).toBeNull();
    expect(row.refundedMinor).toBe(0);
    expect(body.order.chargebackLostMinor).toBe(20000);
  });

  it("writes nothing when the close's own write matches nothing after the release ran", async () => {
    // The release runs before the close's write now, so a close that then matches nothing
    // must roll back rather than commit a released reservation with no loss recorded over
    // it. The row is left exactly as it was: status, figure and note.
    // The answer is the close's own 409, not an error through next: the miss is raised as a
    // marker inside the callback, which rejects the transaction, so the sentence that says
    // nothing was written is true of the release as well as the loss.
    const { row, body, status, tx } = await closeOnce(reservationOrder(), {
      closedMiss: true,
    });
    expect(status).toBe(409);
    expect(String(body?.message)).toBe(MOVED_ON);
    expect(row.refundStatus).toBe("manual_pending");
    expect(row.refundedMinor).toBe(8000);
    expect(row.refundNote).toBeUndefined();
    expect(prisma.notifications.create).not.toHaveBeenCalled();
    // And the guard on that write is the status the arm was taken on, not the value the
    // transaction read: a row that moved in between matches nothing.
    const writes = (tx.orders.updateMany as jest.Mock).mock.calls
      .map((call) => call[0])
      .filter((args) => "chargebackLostMinor" in (args?.data ?? {}));
    expect(writes).toHaveLength(1);
    expect(writes[0].where.refundStatus).toBe("manual_pending");
  });

  it("still abandons a queued refund and clears a disputed stamp", async () => {
    const abandoned = await closeOnce(
      reservationOrder({
        // 300.00 charged and 300.00 queued, so the cap is not clamped by the total.
        total: 300,
        refundStatus: "pending",
        refundOwedMinor: 30000,
        refundedMinor: 30000,
        refundSettledMinor: 10000,
        refundSettledBaseMinor: null,
      }),
    );
    expect(abandoned.status).toBe(200);
    expect(abandoned.body.refundAbandoned).toEqual({ amountMinor: 20000, status: "pending" });
    expect(abandoned.row.refundNote).not.toBe(CHARGEBACK_LOSS_NO_REFUND_NOTE);
    // The abandoned arm ends the committed figure at the marker: this close cancels a
    // refund nobody will send, so the only refunded money that stays recorded is the money
    // that really left earlier - 100.00 of the 300.00 cap. It used to keep the figure it
    // had, which left the cancelled reservation counted as a refund that never moved.
    expect(abandoned.row.refundedMinor).toBe(10000);

    const disputed = await closeOnce(
      reservationOrder({
        refundStatus: "disputed",
        refundOwedMinor: null,
        refundedMinor: 0,
        refundSettledMinor: null,
        refundSettledBaseMinor: null,
      }),
    );
    expect(disputed.status).toBe(200);
    expect(disputed.row.refundStatus).toBeNull();
  });

  it("tells the seller once, in the words the case decision already uses", async () => {
    await closeOnce(reservationOrder());
    // By receiver, not by count. This case means "the seller is told once", and a count over every
    // notification says "only one person in the world was told anything" - which stopped being true
    // when the close began telling the buyer on the arm that clears a refund they were owed. Counting
    // the seller's own calls keeps the thing this case exists for (a double notice to the seller still
    // reds it) without breaking every time the product tells one more person something.
    const toSeller = (prisma.notifications.create as jest.Mock).mock.calls.filter(
      (call: any[]) => call[0]?.data?.receiverId === "seller-1",
    );
    expect(toSeller).toHaveLength(1);
    const data = toSeller[0][0].data;
    expect(data.receiverId).toBe("seller-1");
    // The sentence is the one on case-decision's manual_settled arm, word for word.
    expect(data.message).toContain(
      "was closed without a refund: the buyer's bank reversed the payment through a chargeback, so the money went back to the buyer and this sale is no longer counted as earnings.",
    );
    // Not the decision's own title: no case decided this order.
    expect(data.title).not.toBe("A case on your order was decided");
  });

  it("says nothing to the seller when the close did not happen", async () => {
    const { status } = await closeOnce(reservationOrder(), { closedMiss: true });
    expect(status).toBe(409);
    expect(prisma.notifications.create).not.toHaveBeenCalled();
  });
});

// Row 2054, at the third write site. The close used to write the loss figure straight onto the row,
// which on a payment carrying an earlier loss replaced that loss with this one. It now names the
// dispute it is about and lets the figure be derived from the ledger, where every lost dispute is
// already debited under its own key.
describe("the close names the loss it records rather than overwriting the figure", () => {
  it("pushes the dispute id and recomputes the figure from the ledger", async () => {
    ledgerRows = [
      { idempotencyKey: `order:${ORDER_ID}:chargeback:dp_1`, amountMinor: 15000, direction: "debit" },
      { idempotencyKey: `order:${ORDER_ID}:chargeback:dp_2`, amountMinor: 25000, direction: "debit" },
    ];
    try {
      const { tx, row } = await closeOnce({
        ...reservationOrder(),
        chargebackDisputeId: "dp_2",
        chargebackLossIds: ["dp_1"],
        chargebackLostMinor: 15000,
        chargebackLostAt: new Date("2026-12-01T00:00:00Z"),
      });

      const closeWrite = tx.orders.updateMany.mock.calls
        .map((call: any[]) => call[0])
        .find((args: any) => "reconciliationClearedAt" in (args?.data ?? {}));
      // The id is named; the figure is not written by this statement any more.
      expect(closeWrite.data.chargebackLossIds).toEqual({ push: ["dp_2"] });
      expect(closeWrite.data.chargebackLostMinor).toBeUndefined();
      // And the figure that lands is the sum of both disputes, not this one alone.
      // The figure that lands is the sum of both disputes, not this one alone. (The double applies plain
      // values to the row and not Mongo's push/set operators, so the list itself is asserted on the write.)
      expect(row.chargebackLostMinor).toBe(40000);
    } finally {
      ledgerRows = [];
    }
  });
});
