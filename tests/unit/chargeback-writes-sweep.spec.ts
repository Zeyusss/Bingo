import { transactionView } from "../helpers/interactive-transaction-fixture";
// The sweep that applies a dispute decision a crash left unapplied.
//
// The question every case here asks is the one the design turns on: which rows does a run
// act on, and what does it do with the ones it does not? The marker is the whole record -
// an explicit null on a decided row is a crash, an absent marker is a row decided before
// the column existed - so a filter that confuses the two either re-applies a decision to
// orders that already carry it, or silently never repairs anything.
//
// The prisma client is a mock and that is a real limit: a mocked updateMany returns
// whatever the case told it to, so nothing here proves a where means what it says. The
// clause shapes are pinned in tests/unit/optional-column-filters.spec.ts and the semantics
// are measured against a real replica set in
// tests/integration/chargeback-decision-writes-sweep.spec.ts.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

const mockLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => mockLogger,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    chargeback_disputes: {
      findMany: jest.fn(),
      count: jest.fn(),
      updateMany: jest.fn(),
    },
    orders: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
      // The decision write goes through the event writer, which reads the row before it
      // claims it to fold the state snapshot and reads it back for the sequence number.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 0, stateProjection: null }),
    },
    // The decision is a fact on the order's own log now, so the double needs the model the
    // writer reaches for.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
  },
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  syncSellerLedgerQuietly: jest.fn().mockResolvedValue(undefined),
}));

import prisma from "@packages/libs/prisma";
import { syncSellerLedgerQuietly } from "../../apps/order-service/src/utils/seller-ledger-write";
import {
  DISPUTE_WRITES_SWEEP_GRACE_MS,
  DISPUTE_WRITES_SWEEP_PAGE,
  describeDisputeSweep,
  disputeWritesInGraceWhere,
  disputeWritesLegacyWhere,
  disputeWritesSweepWhere,
  sweepDisputeOrderWrites,
} from "../../apps/order-service/src/utils/chargeback-writes-sweep";

const db = prisma as any;
// The client the sweep writes through, with the transaction the real client opens: the sweep hands
// `recordOrderEventIn` the root, and that call refuses a handle that can neither open one nor be one.
db.$transaction = jest.fn(async (fn: any) => fn(transactionView(db)));

const NOW = new Date("2026-12-10T12:00:00Z");
const ORDER = {
  id: "o1",
  total: 250,
  refundStatus: null,
  shop: { sellerId: "seller-1" },
};

const pendingRow = (over: Record<string, unknown> = {}) => ({
  orderId: "o1",
  disputeId: "dp_1",
  paymentIntentId: "pi_1",
  state: "lost",
  ...over,
});

const ordersUpdate = (predicate: (args: any) => boolean) =>
  db.orders.updateMany.mock.calls.map((call: any[]) => call[0]).find(predicate);

const stampWrite = () => ordersUpdate((args) => args?.data && "needsReconciliationAt" in args.data);
const refundWrite = () => ordersUpdate((args) => args?.data && "refundStatus" in args.data);
// The decision write carries the order's folded snapshot and its version stamp as well as the
// refund state, so a case reads the refund fields off it rather than comparing the whole data
// object. What the snapshot holds is pinned where it is folded (order-projection.spec.ts).
const refundData = (args: any) => ({
  refundStatus: args?.data?.refundStatus,
  updatedAt: args?.data?.updatedAt,
});
const markerWrite = () =>
  db.chargeback_disputes.updateMany.mock.calls
    .map((call: any[]) => call[0])
    .find((args: any) => args?.data && "ordersWrittenAt" in args.data);

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.chargeback_disputes.findMany.mockResolvedValue([]);
  db.chargeback_disputes.count.mockResolvedValue(0);
  // The marker write's count is the number of rows it marked, which is what the run reports.
  db.chargeback_disputes.updateMany.mockImplementation(async (args: any) => ({
    count: args?.where?.orderId?.in?.length ?? 1,
  }));
  db.orders.findMany.mockResolvedValue([ORDER]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("the rows a run looks at", () => {
  it("asks for decided rows whose marker is an explicit null, and nothing else", async () => {
    await sweepDisputeOrderWrites({ now: NOW });

    const where = db.chargeback_disputes.findMany.mock.calls[0][0].where;
    // The decision states, and only those: a row the claim did not decide has no marker to
    // be pending, and an open row repaired by this sweep would be a decision invented.
    expect(where.state).toEqual({ in: ["won", "lost", "closed_other"] });
    // Explicit null, not absent: `isSet: false` is the legacy set, which this run counts and
    // never touches. A bare `null` arm would be the same filter today and would stop being it
    // the moment the client changed how it compiles one.
    expect(where.ordersWrittenAt).toEqual({ isSet: true, equals: null });
    // Past the grace window, counted from the decision rather than from the last write.
    expect(where.decidedAt).toEqual({
      lte: new Date(NOW.getTime() - DISPUTE_WRITES_SWEEP_GRACE_MS),
    });
    // Oldest decision first, bounded page.
    expect(db.chargeback_disputes.findMany.mock.calls[0][0].orderBy).toEqual({ decidedAt: "asc" });
    expect(db.chargeback_disputes.findMany.mock.calls[0][0].take).toBe(DISPUTE_WRITES_SWEEP_PAGE);
    // And it is the exported filter itself, not a hand-built twin: the where the run asks
    // the database for and the where the cases above read are one object, so a case cannot
    // pass against a filter the run does not use.
    expect(where).toEqual(
      disputeWritesSweepWhere(new Date(NOW.getTime() - DISPUTE_WRITES_SWEEP_GRACE_MS)),
    );
  });

  it("counts the rows it deliberately skips, so a skip cannot read as nothing to do", async () => {
    db.chargeback_disputes.count
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(7);

    const result = await sweepDisputeOrderWrites({ now: NOW });

    const [first, second] = db.chargeback_disputes.count.mock.calls.map((call: any[]) => call[0].where);
    // In grace: the same decision filter, the other side of the window.
    expect(first).toEqual(disputeWritesInGraceWhere(new Date(NOW.getTime() - DISPUTE_WRITES_SWEEP_GRACE_MS)));
    // Legacy: the absent marker, which the null filter cannot select and nothing else would
    // mention.
    expect(second).toEqual(disputeWritesLegacyWhere());
    expect(result.inGrace).toBe(4);
    expect(result.legacy).toBe(7);
    expect(result.unknown).toEqual([]);
  });

  it("records a count it could not read as unknown rather than as zero", async () => {
    db.chargeback_disputes.count
      .mockRejectedValueOnce(new Error("count timed out"))
      .mockResolvedValueOnce(3);
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow()]);

    const result = await sweepDisputeOrderWrites({ now: NOW });

    // Zero would be "nothing to see"; the database refused the question.
    expect(result.inGrace).toBeNull();
    expect(result.legacy).toBe(3);
    expect(result.unknown).toEqual(["inGrace"]);
    // And the rows it could complete are still completed: a count is not the work.
    expect(result.completed).toBe(1);
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalled();
  });
});

describe("applying a decision the crash left unapplied", () => {
  it("re-runs the handler's own writes and marks the row", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow()]);

    const result = await sweepDisputeOrderWrites({ now: NOW });

    // The stamp, with the handler's own where and data: the sweep cannot apply a decision
    // the handler would not, so the queue and the hand-payout guard cannot tell them apart.
    const stamp = stampWrite();
    expect(stamp.where.paymentIntentId).toBe("pi_1");
    expect(stamp.data.needsReconciliationAt).toEqual(NOW);
    expect(stamp.data.chargebackDisputeId).toBe("dp_1");
    // The refund state, and the wallet sync the order columns feed.
    expect(refundData(refundWrite())).toEqual({ refundStatus: "disputed", updatedAt: NOW });
    // And the fact it recorded, keyed on the order and the dispute: a close re-run by this
    // sweep has to leave the same event the handler would have.
    expect(db.order_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId: "o1",
        kind: "chargeback_lost",
        idempotencyKey: "chargeback_lost:o1:dispute:dp_1",
      }),
    });
    expect(syncSellerLedgerQuietly).toHaveBeenCalledWith("o1", expect.anything());
    // And the marker, conditional on it still being pending, so the count says who finished.
    expect(markerWrite()).toEqual({
      where: {
        disputeId: "dp_1",
        orderId: { in: ["o1"] },
        AND: [{ ordersWrittenAt: { isSet: true, equals: null } }],
      },
      data: { ordersWrittenAt: NOW },
    });
    expect(result).toMatchObject({ looked: 1, completed: 1, alreadyMarked: 0, queued: 0 });
  });

  it("keeps the handler's refund vocabulary, unverified included, on both clauses", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow()]);
    db.orders.findMany.mockResolvedValue([{ ...ORDER, refundStatus: "unverified" }]);

    await sweepDisputeOrderWrites({ now: NOW });

    // The words here are the handler's, and "unverified" is the one a committed refund
    // carries when the provider could not be read. The extraction is only worth anything
    // if the two copies cannot drift: a sweep whose list stops one word short overwrites
    // the row the settle sweep is asking about, and a wallet sync planned from a short
    // set debits a seller for a refund that is still in question.
    expect(refundWrite().where.AND[0].OR[0]).toEqual({
      refundStatus: { notIn: ["refunded", "pending", "manual", "manual_pending", "unverified"] },
    });
    expect(syncSellerLedgerQuietly).not.toHaveBeenCalled();
  });

  it("applies the win arm to a row that records a win", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow({ state: "won" })]);

    await sweepDisputeOrderWrites({ now: NOW });

    // The row's own state is the decision: `won` clears the stamp and the loss, and the
    // other two states stamp. Reading the state as anything else would put a loss back on
    // money the bank returned.
    expect(stampWrite().data.needsReconciliationAt).toBeNull();
    expect(refundWrite().data.refundStatus).toBeNull();
  });

  it("treats a closed-with-neither-outcome row as the lost arm, like the handler does", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow({ state: "closed_other" })]);

    await sweepDisputeOrderWrites({ now: NOW });

    expect(stampWrite().data.needsReconciliationAt).toEqual(NOW);
    expect(refundWrite().data.refundStatus).toBe("disputed");
  });

  it("claims each order of the payment on its own, and records one event per claim", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([
      pendingRow({ orderId: "o1" }),
      pendingRow({ orderId: "o2" }),
    ]);
    db.orders.findMany.mockResolvedValue([ORDER, { ...ORDER, id: "o2" }]);

    const result = await sweepDisputeOrderWrites({ now: NOW });

    // The guarantee changed shape here and this case is what says so. It used to be "one
    // write per payment": a single updateMany named the payment intent and the same rows were
    // written once however many orders it carried. A decision is now one claim per order,
    // because the event it records is per order - an event written for an order the claim did
    // not match would say the dispute was lost over a row that still says nothing about it.
    // So: two orders, two claims, two events, and no claim that covers both.
    const claims = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((args: any) => args?.data && "refundStatus" in args.data);
    expect(claims).toHaveLength(2);
    expect(claims.map((args: any) => args.where.id).sort()).toEqual(["o1", "o2"]);
    // Named by the order and nothing else: a claim that still named the payment would be the
    // old shape wearing an id, and it would match the other order's row.
    for (const claim of claims) {
      expect(claim.where).not.toHaveProperty("paymentIntentId");
    }
    const events = db.order_events.create.mock.calls.map((call: any[]) => call[0].data);
    expect(events.map((event: any) => event.orderId).sort()).toEqual(["o1", "o2"]);
    for (const event of events) {
      expect(event.kind).toBe("chargeback_lost");
      // The dispute is what makes the fact the same fact, the order is what makes it a
      // different row: one dispute on two orders of a payment is two events, not one twice.
      expect(event.idempotencyKey).toBe(`chargeback_lost:${event.orderId}:dispute:dp_1`);
    }
    // The marker still names every row of the decision in one write, because it is the
    // decision row's own record of what it wrote, not a per-order fact.
    expect(markerWrite().where.orderId).toEqual({ in: ["o1", "o2"] });
    expect(result.completed).toBe(2);
  });

  it("says so when the decision was already marked by the time it went to complete it", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow()]);
    // The handler's own retry, or another instance, finished the same decision first.
    db.chargeback_disputes.updateMany.mockResolvedValue({ count: 0 });

    const result = await sweepDisputeOrderWrites({ now: NOW });

    // Not an error and not a completion: the count is the evidence of who applied it, and
    // nothing is taken off a row another writer already finished.
    expect(result).toMatchObject({ completed: 0, alreadyMarked: 1, queued: 0 });
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledTimes(1);
  });

  it("leaves a row it could not apply pending, and still repairs the others on the page", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([
      pendingRow({ orderId: "o1", disputeId: "dp_1" }),
      pendingRow({ orderId: "o9", disputeId: "dp_9", paymentIntentId: "pi_9" }),
    ]);
    db.orders.findMany
      .mockRejectedValueOnce(new Error("orders read failed"))
      .mockResolvedValueOnce([{ ...ORDER, id: "o9" }]);

    const result = await sweepDisputeOrderWrites({ now: NOW });

    // The failed payment keeps its marker: nothing is recorded as done that is not done, and
    // the next run finds it at the head of the page.
    expect(result).toMatchObject({ looked: 2, completed: 1, queued: 1 });
    const marked = markerWrite();
    expect(marked.where.disputeId).toBe("dp_9");
    expect(db.chargeback_disputes.updateMany).toHaveBeenCalledTimes(1);
    // And the failure is said out loud with the ids a person needs, because a row that stays
    // here is a decision nobody has applied.
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("dp_1"));
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("o1"));
  });

  it("does nothing at all when no row is waiting", async () => {
    const result = await sweepDisputeOrderWrites({ now: NOW });

    expect(result).toMatchObject({ looked: 0, completed: 0, alreadyMarked: 0, queued: 0 });
    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.chargeback_disputes.updateMany).not.toHaveBeenCalled();
  });
});

describe("what a run says it did", () => {
  it("builds the sentence and the record from the same counts", () => {
    const result = {
      looked: 3,
      completed: 2,
      alreadyMarked: 1,
      queued: 0,
      inGrace: 4,
      legacy: 7,
      unknown: [],
    };

    const { sentence, details } = describeDisputeSweep(result);

    // One claim in two places: the line a person reads and the run the dashboard keeps are
    // the same counts, so they cannot drift into disagreeing about what a run repaired.
    expect(details).toEqual({
      looked: 3,
      completed: 2,
      alreadyMarked: 1,
      queued: 0,
      inGrace: 4,
      legacy: 7,
      unknown: [],
    });
    expect(sentence).toContain("3 row(s) past the grace window");
    expect(sentence).toContain("2 completed");
    expect(sentence).toContain("1 already marked");
    expect(sentence).toContain("0 left for the next run");
    expect(sentence).toContain("4 in grace");
    expect(sentence).toContain("7 legacy");
  });

  it("says unknown for a count it could not read instead of dropping it", () => {
    const { sentence, details } = describeDisputeSweep({
      looked: 1,
      completed: 1,
      alreadyMarked: 0,
      queued: 0,
      inGrace: null,
      legacy: null,
      unknown: ["inGrace", "legacy"],
    });

    // A count that failed is not a count of nothing, and a sentence that left it out would
    // read as a clean run.
    expect(sentence).toContain("unknown in grace");
    expect(sentence).toContain("unknown legacy");
    expect(details.inGrace).toBeNull();
    expect(details.legacy).toBeNull();
    expect(details.unknown).toEqual(["inGrace", "legacy"]);
  });
});
