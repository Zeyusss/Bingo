import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";
import { asTransactionHandle, asTransactionClient } from "../helpers/interactive-transaction-fixture";
// A paid session that completion refused while a case held the money leaves an
// obligation. The case's decision drains it. Every check here is on a named
// outcome or on the clause the close carries, because the defects these rows keep
// finding are a drain that did nothing and reported success, and a close that
// hands another case's order to the refund queue.
import {
  drainRefundObligation,
  drainRefundObligationBySession,
  refundCloseable,
  refundDecidedAtAll,
  refundNotDecided,
} from "../../apps/order-service/src/utils/refund-obligations";
import { noCaseHoldsTheMoney } from "../../apps/order-service/src/utils/case-rules";

// Since the event chain landed, the drain offers each order its own write: a write
// that closes many rows cannot name the order the event it records is about. These
// helpers put the per-order writes back together, so a check can still ask what the
// drain tried to close as a set and which clause it offered each order to.
const orderWrites = (tx: any) => tx.orders.updateMany.mock.calls.map((call: any) => call[0]);
const offeredTo = (tx: any, arm: any) =>
  orderWrites(tx).filter((write: any) =>
    (write.where.AND ?? []).some((candidate: any) => JSON.stringify(candidate) === JSON.stringify(arm)),
  );
const idsOf = (writes: any[]) => writes.map((write: any) => (write.where.id.in ?? [write.where.id])[0]);

type State = { candidates?: Array<{ id: string }>; left?: any[]; cased?: string[] };

const makeTx = (state: State = {}) => asTransactionClient(asTransactionHandle({
  orders: {
    findUnique: jest.fn().mockResolvedValue({ sessionId: "sess-1", stateVersion: 0 }),
    // Two reads: the orders this drain may close, then what is still held.
    findMany: jest.fn(async ({ select }: any) =>
      select && select.id ? (state.candidates ?? [{ id: "o3" }]) : (state.left ?? []),
    ),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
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
  order_cases: {
    // Whole rows from the both-types reader: one case on each order this state says is cased,
    // unclassified, which is the state `caseStanding` treats as owning its order.
    aggregateRaw: caseRowsAggregateRaw(
      (state.cased ?? []).map((orderId, i) => ({ id: `case-cased-${i + 1}`, orderId })),
    ),
    // The typed read this cut replaced, modelled rather than removed: Prisma casts an `orderId`
    // filter to an ObjectId, so a row whose column holds a plain string is invisible to it. A
    // case written against this double is a case the old read answered "no case" to.
    findMany: jest.fn(async () => []),
  },
  refund_obligations: {
    findUnique: jest.fn().mockResolvedValue({ id: "ob-1", status: "held" }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
}));

const base = { orderId: "o1", caseId: "c1" };

describe("draining a refund obligation", () => {
  it("closes the session's other orders and queues their refund", async () => {
    const tx = makeTx();
    const r = await drainRefundObligation(tx, { ...base });

    expect(r.outcome).toBe("drained");
    const closeWhere = tx.orders.updateMany.mock.calls[0][0].where;
    expect(closeWhere).toMatchObject({
      sessionId: "sess-1",
      status: { in: ["pending_payment", "abandoned"] },
      id: { in: ["o3"] },
    });
    // The clause every unattended close carries. settle-pending-refund selects
    // Cancelled + refundStatus "pending" with no case filter, so an order a case
    // still holds must never be closed here.
    // Row 820: the queuing write asks the stricter question. The read above keeps
    // the drain's filter because a pending order has to reach the status-only
    // write, but a write carrying that same filter would rewrite a refund that had
    // already started as one this drain queued.
    expect(closeWhere.AND).toEqual([...noCaseHoldsTheMoney().AND, refundDecidedAtAll]);
    // And on the read that decides what may be closed at all, so a held order is
    // never even a candidate. The read asks the wider question: it also takes the
    // two states the close below carries without queuing anything on them.
    expect(tx.orders.findMany.mock.calls[0][0].where.AND).toEqual([...noCaseHoldsTheMoney().AND, refundCloseable]);
    expect(tx.orders.updateMany.mock.calls[0][0].data).toMatchObject({
      status: "Cancelled",
      refundStatus: "pending",
    });
    expect(tx.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "drained", drainOutcome: "drained" }),
      }),
    );
  });

  // The figure this drain's own decision proves, written with the status that queues it. The order
  // was never fulfilled and the session's money is going back whole, so what it owes is its total
  // less what has already settled - and a row that lands without it is priced by a person later.
  it("queues each order with the figure its own decision proves", async () => {
    const tx = makeTx({ candidates: [{ id: "o3", total: 500, refundSettledMinor: 0 }] as any });
    await drainRefundObligation(tx, { ...base });

    expect(tx.orders.updateMany.mock.calls[0][0].data).toMatchObject({
      status: "Cancelled",
      refundStatus: "pending",
      refundOwedMinor: 50000,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
    });
  });

  it("writes the net figure, not the order total, when part of the order has settled", async () => {
    const tx = makeTx({ candidates: [{ id: "o3", total: 500, refundSettledMinor: 20000 }] as any });
    await drainRefundObligation(tx, { ...base });

    expect(tx.orders.updateMany.mock.calls[0][0].data).toMatchObject({
      refundOwedMinor: 30000,
      refundSettledBaseMinor: 20000,
    });
  });

  // A row whose settled marker already covers its total owes nothing, and `isSendableRefundMinor`
  // wants a whole number above zero: the write records nulls with no source rather than a zero cap
  // that would read as a priced row owing 0.00. The arm above then treats it as unpriced and a
  // person prices it, which is the right answer for a row nothing is owed on.
  it("records no cap rather than a zero when the settled marker already covers the total", async () => {
    const tx = makeTx({ candidates: [{ id: "o3", total: 500, refundSettledMinor: 50000 }] as any });
    await drainRefundObligation(tx, { ...base });

    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundOwedSource).toBeNull();
    expect(data.refundSettledBaseMinor).toBeNull();
  });

  it("records no cap rather than a NaN when the order's total cannot be priced", async () => {
    const tx = makeTx({ candidates: [{ id: "o3", total: null, refundSettledMinor: 0 }] as any });
    await drainRefundObligation(tx, { ...base });

    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundOwedSource).toBeNull();
    expect(data.refundSettledBaseMinor).toBeNull();
  });

  it("refuses to report a drain whose outcome it could not write down", async () => {
    // The claim's count is read and so is this stamp's: the row is claimed inside
    // this transaction, so a stamp that matches nothing means it went between the
    // two, and nothing in this file or its one caller deletes a refund_obligations
    // row. Left silent, the session's orders are closed and the outcome is never
    // recorded - a drain that reports success over a row that no longer exists.
    const tx = makeTx();
    tx.refund_obligations.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(drainRefundObligation(tx, { ...base })).rejects.toThrow(/could not be stamped/i);
  });

  it("leaves an order another case holds closed and queued for nobody, and keeps the row held", async () => {
    // The session has a second order another open case owns. Closing it here would
    // put it in the refund queue while that case is still deciding, and settling
    // the row would leave that case's decision with nothing to drain.
    const tx = makeTx({ left: [{ openCaseId: "case-2", fundsFrozenAt: new Date() }] });
    const r = await drainRefundObligation(tx, { ...base });

    expect(r.outcome).toBe("held");
    expect(tx.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "held", drainOutcome: "held" }),
      }),
    );
  });

  it("does not close an order whose only case holds a plain string orderId", async () => {
    // The drain's own version of the defect: the typed read answers nothing for this row, so the
    // order looked uncased and was closed and queued for a refund while a case still held it.
    const tx = makeTx({ candidates: [{ id: "o3" }] });
    // One open case on the order, holding a plain string `orderId`.
    (tx.order_cases as any).aggregateRaw = caseRowsAggregateRaw([
      { id: "case-s1", orderId: "o3", status: "open", decisionOutcome: null },
    ]);
    const r = await drainRefundObligation(tx, { ...base });

    // Not "drained": that is what the old read answered, and it closed the order and queued a
    // refund while a case still held the money.
    expect(r.outcome).not.toBe("drained");
    const closed = tx.orders.updateMany.mock.calls.map((call: any) => call[0]?.where?.id?.in ?? []);
    expect(closed.flat()).not.toContain("o3");
  });

  it("never closes the order the decision decided, even when it refunded nothing", async () => {
    // reasonCode is free text, so a no_refund for a reason the closed set does not
    // name must not turn into a refund of the very order the decision was about.
    const tx = makeTx();
    await drainRefundObligation(tx, { ...base });

    // The candidate read excludes it, and so does the close itself.
    expect(tx.orders.findMany.mock.calls[0][0].where.id).toEqual({ not: "o1" });
    expect(tx.orders.updateMany.mock.calls[0][0].where.id).toEqual({ in: ["o3"] });
  });

  // Row 1133. A status this drain does not know used to answer "nothing_owed", and every
  // caller takes that answer as success: the session is acked and nothing ever drains it.
  it("answers an unrecognised obligation status for itself instead of nothing_owed", async () => {
    const tx = makeTx();
    tx.refund_obligations.findUnique.mockResolvedValue({ id: "ob-1", status: "settling" });

    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1" });

    expect(r.outcome).toBe("unrecognised_status");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.refund_obligations.updateMany).not.toHaveBeenCalled();
  });

  it("records nothing_owed, not a drain, when the session had nothing left to close", async () => {
    const tx = makeTx({ candidates: [] });
    const r = await drainRefundObligation(tx, { ...base });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ drainOutcome: "nothing_owed" }) }),
    );
  });

  it("releases the session's other orders whatever the decision did with its own", async () => {
    // No decision type keeps money beyond the order it was decided on, and the
    // drain no longer reads the outcome or a reason code at all: the deciding
    // order is excluded by identity. This is the shape the reviewer measured -
    // o1 held and decided, o3 unheld and pending - and o3 must be closed and
    // queued rather than left pending with nothing recording it as owed.
    const tx = makeTx();
    const r = await drainRefundObligation(tx, { ...base });

    expect(r.outcome).toBe("drained");
    expect(tx.orders.updateMany.mock.calls[0][0].where.id).toEqual({ in: ["o3"] });
    expect(tx.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "drained", drainOutcome: "drained" }),
      }),
    );
  });

  it("does nothing when the session left no obligation", async () => {
    const tx = makeTx();
    tx.refund_obligations.findUnique.mockResolvedValue(null);
    const r = await drainRefundObligation(tx, { ...base });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("loses the claim without closing an order", async () => {
    // The claim is taken before the close, so a decision that lost it to another
    // decision on the same session writes nothing: no order is closed, and nothing
    // is left to undo.
    const tx = makeTx();
    tx.refund_obligations.updateMany.mockResolvedValue({ count: 0 });
    const r = await drainRefundObligation(tx, { ...base });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.orders.findMany).not.toHaveBeenCalled();
  });
});

describe("draining by session, where no decision names an order", () => {
  // The webhook's redelivery path knows only the session: a held row can be
  // written after the decision that would have drained it has committed, and this
  // is the only thing left that will look at the session.
  it("closes the session's orders without excluding any of them", async () => {
    const tx = makeTx();
    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1" });

    expect(r.outcome).toBe("drained");
    const closeWhere = tx.orders.updateMany.mock.calls[0][0].where;
    expect(closeWhere.id).toEqual({ in: ["o3"] });
    // Row 820: the queuing write asks the stricter question. The read above keeps
    // the drain's filter because a pending order has to reach the status-only
    // write, but a write carrying that same filter would rewrite a refund that had
    // already started as one this drain queued.
    expect(closeWhere.AND).toEqual([...noCaseHoldsTheMoney().AND, refundDecidedAtAll]);
    expect(tx.orders.findMany.mock.calls[0][0].where.AND).toEqual([...noCaseHoldsTheMoney().AND, refundCloseable]);
    expect(tx.orders.findMany.mock.calls[0][0].where.id).toBeUndefined();
    expect(tx.refund_obligations.updateMany.mock.calls[0][0].data).not.toHaveProperty("drainedByCaseId");
  });

  it("keeps the row held while another case still holds one of its orders", async () => {
    const tx = makeTx({ left: [{ openCaseId: "c9", fundsFrozenAt: new Date() }] });
    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1" });

    expect(r.outcome).toBe("held");
    expect(tx.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "held", drainedAt: null, drainedByCaseId: null }),
      }),
    );
  });

  it("settles the row drained when nothing is left to close and nothing is held", async () => {
    const tx = makeTx({ candidates: [], left: [] });
    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1" });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "drained", drainOutcome: "nothing_owed" }),
      }),
    );
  });
});

// Row 727: the drain's candidate close ignores the order's own refund state.
//
// The read and the close both filter on session, status and the case clause, and
// on nothing about refunds - while the close writes refundStatus "pending" and an
// owed note. So an order whose refund has already gone back, or is already being
// retried or held for a person, is picked up by a drain of the session's OTHER
// orders and put back in the settle job's queue as owed again. The only thing
// between that and a second payment is the settle job's own check, which is
// downstream of the write rather than at it.
// The refund clause the drain carries, wherever it sits in the where's AND list.
// Selected by the field it constrains rather than by position, so the fake applies
// the clause the code passes instead of a shape the test assumed.
const refundClauseArms = (where: any): any[] =>
  [...(where?.AND ?? [])].filter(
    (arm: any) => Array.isArray(arm?.OR) && arm.OR.some((c: any) => c && "refundStatus" in c),
  );

// Prisma on Mongo treats an absent field and an explicit null differently: a
// negated literal does not match an absent field, and `isSet: false` is the arm
// that does. The fake keeps the two apart so each arm of the clause has a row
// that needs it, and removing either arm goes red.
const hasRefundStatus = (row: any) => Object.prototype.hasOwnProperty.call(row, "refundStatus");

const matchesRefundClause = (where: any, row: any) =>
  refundClauseArms(where).every((arm: any) =>
    arm.OR.some((c: any) => {
      const v = c.refundStatus;
      if (v && typeof v === "object") {
        if ("isSet" in v) return v.isSet === false ? !hasRefundStatus(row) : hasRefundStatus(row);
        if (Array.isArray(v.notIn)) return hasRefundStatus(row) && !v.notIn.includes(row.refundStatus);
        if (Array.isArray(v.in)) return hasRefundStatus(row) && v.in.includes(row.refundStatus);
      }
      if (typeof v === "string") return hasRefundStatus(row) && row.refundStatus === v;
      return false;
    }),
  );

describe("row 727: the drain leaves an order whose refund decision is already made", () => {
  const rows = [
    { id: "o2", refundStatus: "refunded" },
    { id: "o3", refundStatus: null },
    { id: "o4", refundStatus: "disputed" },
    { id: "o5" },
    { id: "o6", refundStatus: "pending" },
  ];
  const candidatesFrom = (tx: any, set: any[]) =>
    tx.orders.findMany.mockImplementation(async ({ where, select }: any) => {
      if (!(select && select.id)) return [];
      return set
        .filter((row) => matchesRefundClause(where, row))
        .map((row) => ({ id: row.id, refundStatus: row.refundStatus }));
    });

  it("queues a refund for the orders with none, an explicit null and an absent field alike", async () => {
    const tx = makeTx();
    candidatesFrom(tx, rows);

    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    expect(r.outcome).toBe("drained");
    // o4 is under a bank dispute and is left alone. o3 carries an explicit null
    // and o5 has no field at all; both are orders with no refund on them and both
    // are closed as owed. o2 is refunded and o6 has a refund moving: neither is
    // re-queued, and both are closed by the status-only write below (row 815).
    const queued = offeredTo(tx, refundDecidedAtAll);
    expect(idsOf(queued)).toEqual(["o3", "o5"]);
    expect(queued[0].data).toMatchObject({
      status: "Cancelled",
      refundStatus: "pending",
    });
  });

  it("closes an order whose refund is already pending, or already back, with a status-only write", async () => {
    const tx = makeTx();
    candidatesFrom(tx, rows);

    await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    // The settle job only picks up Cancelled + refundStatus "pending"
    // (settle-pending-refund.cli.ts:30), so a pending order has to leave
    // pending_payment; its refund state and note are left exactly as they are.
    // A refunded order's money is already back and its row is the only record of
    // that, so it needs the same close and nothing else (row 815).
    const statusOnly = offeredTo(tx, { refundStatus: { in: ["pending", "refunded"] } });
    // Every candidate is offered to this write, and its clause decides which ones
    // it may close (row 820): a row whose refund started after the read was
    // refused by the queuing write and has to land here, or it is left open with a
    // refund queued and nothing that selects it.
    expect(idsOf(statusOnly)).toEqual(["o2", "o3", "o5", "o6"]);
    expect(statusOnly[0].where.AND).toContainEqual({ refundStatus: { in: ["pending", "refunded"] } });
    expect(statusOnly[0].data).toMatchObject({ status: "Cancelled", updatedAt: expect.any(Date) });
  });

  it("leaves an order under a bank dispute alone, because the bank decides that money", async () => {
    // The chargeback handler marks every order on the payment intent that has no
    // refund on it, including one still in pending_payment (orders.ts:1188-1213).
    // Queuing a refund on it would pay the buyer while the bank takes the money
    // back, which is the refund case-decision.ts:578-583 refuses.
    const tx = makeTx();
    candidatesFrom(tx, [
      { id: "o4", refundStatus: "disputed" },
      { id: "o3", refundStatus: null },
    ]);

    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    expect(r.outcome).toBe("drained");
    expect(idsOf(offeredTo(tx, refundDecidedAtAll))).toEqual(["o3"]);
  });

  it("carries the clause on the writes as well as the read", async () => {
    const tx = makeTx();
    candidatesFrom(tx, rows);

    await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    // Both arms, and the decided states a close must not override. "pending" is
    // absent on purpose: that order is closed by the status-only write above.
    // "manual_settled" is here because it is a decided state too: a refund paid by
    // hand is on the record, and a close must not write over it as if none was.
    expect(refundNotDecided.OR).toEqual([
      { refundStatus: { notIn: ["manual", "manual_pending", "manual_settled", "refunded", "disputed", "unverified"] } },
      { refundStatus: { isSet: false } },
    ]);
    expect(tx.orders.findMany.mock.calls[0][0].where.AND).toContainEqual(refundCloseable);
    // The queuing write does not keep the drain's own filter, and that is row 820:
    // the read has to let a pending order through, so a write carrying the same
    // clause would rewrite a refund that had already started. It asks the stricter
    // question - no decision on the row at all - and the status-only write names
    // the two states it may close rather than everything it may not: a refund that
    // turned "manual" or "disputed" between the read and the write is a person's or
    // the bank's decision and is left where it is.
    // Every write carries one of the two arms, one order at a time: the queuing
    // write the stricter question above, the status-only write the two states it
    // may close.
    expect(idsOf(offeredTo(tx, refundDecidedAtAll))).toEqual(["o3", "o5"]);
    expect(idsOf(offeredTo(tx, { refundStatus: { in: ["pending", "refunded"] } }))).toEqual([
      "o2",
      "o3",
      "o5",
      "o6",
    ]);
  });
});

// Row 725: a claim that matches nothing is not one outcome.
//
// The drain takes the row by updating it where status is "held", and a zero count
// used to be answered as nothing_owed - which reads as success to every caller. A
// zero can mean the row was already drained, that another drain took it at the
// same moment, or that the row is not there at all. The first two are success and
// the third is a fault: the session the caller is settling has lost its record,
// and answering quietly leaves it that way. The read that tells them apart is the
// fix.
describe("row 725: a claim that matches nothing says which nothing it was", () => {
  it("throws when the obligation it claimed is gone, instead of answering nothing_owed", async () => {
    const tx = makeTx();
    tx.refund_obligations.updateMany.mockResolvedValueOnce({ count: 0 });
    tx.refund_obligations.findUnique
      .mockResolvedValueOnce({ id: "ob-1", status: "held" })
      .mockResolvedValueOnce(null);

    await expect(
      drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" }),
    ).rejects.toThrow(/refund obligation/i);
    // And it closed nothing on the way: the claim came first.
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("answers nothing_owed when another drain already took the claim", async () => {
    const tx = makeTx();
    tx.refund_obligations.updateMany.mockResolvedValueOnce({ count: 0 });
    tx.refund_obligations.findUnique
      .mockResolvedValueOnce({ id: "ob-1", status: "held" })
      .mockResolvedValueOnce({ id: "ob-1", status: "drained" });

    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });
});

// Row 815: an order whose refund is already back is decided, and every filter
// here read that as "leave it alone". Nothing else closes it - the cleanup only
// deletes, and since this row it does not even delete it - so the order stays in
// pending_payment or abandoned for good, with its row the only record that the
// buyer was paid. It needs the close and nothing else: the money is already back,
// so nothing may be queued on it.
describe("row 815: the drain closes an order whose refund already went back", () => {
  const rows = [
    { id: "o2", refundStatus: "refunded" },
    { id: "o3", refundStatus: null },
    { id: "o6", refundStatus: "pending" },
  ];
  const candidatesFrom = (tx: any, set: any[]) =>
    tx.orders.findMany.mockImplementation(async ({ where, select }: any) => {
      if (!(select && select.id)) return [];
      return set
        .filter((row) => matchesRefundClause(where, row))
        .map((row) => ({ id: row.id, refundStatus: row.refundStatus }));
    });

  it("closes it with the status alone, and queues nothing on it", async () => {
    const tx = makeTx();
    candidatesFrom(tx, rows);

    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    expect(r.outcome).toBe("drained");
    // The read has to see it at all: the drain's own filter names every decided
    // state, "refunded" included, so without the wider clause the close below is
    // never reached and the row is never closed by anything.
    expect(tx.orders.findMany.mock.calls[0][0].where.AND).toContainEqual(refundCloseable);
    // The order with no refund is queued, and only that one: the refunded order
    // keeps its state, because a second refund is the one thing this row could
    // cause.
    expect(idsOf(offeredTo(tx, refundDecidedAtAll))).toEqual(["o3"]);
    const statusOnly = offeredTo(tx, { refundStatus: { in: ["pending", "refunded"] } });
    expect(statusOnly.every((write: any) => !("refundStatus" in (write.data ?? {})))).toBe(true);
    // Every candidate is offered to it and its own clause decides (row 820): a row
    // whose refund started after the read was refused by the queuing write and has
    // to land here, or it stays in pending_payment with a refund queued and nothing
    // that selects it.
    expect(idsOf(statusOnly)).toEqual(["o2", "o3", "o6"]);
    expect(statusOnly[0].where.AND).toContainEqual({ refundStatus: { in: ["pending", "refunded"] } });
    expect(statusOnly[0].data).toMatchObject({ status: "Cancelled", updatedAt: expect.any(Date) });
  });

  it("leaves a hand payout and a bank dispute alone", async () => {
    // The control for the clause above: widening it to every decided state would
    // close a row a person is paying out by hand, and one the bank has taken.
    const tx = makeTx();
    candidatesFrom(tx, [
      { id: "o4", refundStatus: "manual" },
      { id: "o5", refundStatus: "disputed" },
    ]);

    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });
});

// Row 820: the queuing write decided on a read that can be stale.
//
// refundNotDecided carves "pending" out of the states it refuses, and it has to: the
// drain's candidate read must see a pending order so the status-only write can close
// it, because the settle job only picks up Cancelled + "pending". The queuing write
// carried the same clause, so an order whose refund started between the read and the
// write still matched it and was rewritten as "Cancelled, refund pending" with the
// owed note over a refund this drain did not queue - and, when it was a "refunded"
// order that flipped, neither write matched it and it stayed in pending_payment.
// The fix is that each write asks its own question in its own where: the queuing
// write "no refund decision at all", the status-only write "pending or refunded",
// and every candidate is offered to both.
describe("row 820: the writes decide on the row's state at the write, not at the read", () => {
  // The rows the writes land on. The refund fields are optional because a row
  // with no refund decision on it has neither yet, and the writes put them there.
  type StoredOrder = { id: string; status: string; refundStatus?: string; refundNote?: string };

  // A store the writes actually apply to, so a row can change between the read and
  // the write. The read returns `readRows`; the writes match against `store`.
  const racingTx = (readRows: any[], store: any[]) => {
    const matches = (where: any, row: any) => {
      if (where.id?.in && !where.id.in.includes(row.id)) return false;
      if (where.status?.in && !where.status.in.includes(row.status)) return false;
      return matchesRefundClause(where, row);
    };
    const tx: any = makeTx();
    tx.orders.findMany.mockImplementation(async ({ select }: any) =>
      select && select.id ? readRows.map((r) => ({ id: r.id, refundStatus: r.refundStatus })) : [],
    );
    tx.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      const hits = store.filter((row) => matches(where, row));
      for (const row of hits) Object.assign(row, data);
      return { count: hits.length };
    });
    return tx;
  };

  it("closes an order whose refund started after the read, and writes no owed note over it", async () => {
    // The read saw no refund on the row; by the time the write lands, a refund is
    // already queued by another path.
    const store: StoredOrder[] = [{ id: "o3", status: "pending_payment", refundStatus: "pending" }];
    const tx = racingTx([{ id: "o3", refundStatus: null }], store);

    const r = await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    expect(store[0].status).toBe("Cancelled");
    expect(store[0].refundStatus).toBe("pending");
    // The note is the drain's claim that it queued this refund. It did not.
    expect(store[0].refundNote).toBeUndefined();
    expect(r.outcome).toBe("drained");
  });

  it("closes an order whose refund went back after the read, instead of leaving it open", async () => {
    const store: StoredOrder[] = [{ id: "o2", status: "pending_payment", refundStatus: "refunded" }];
    const tx = racingTx([{ id: "o2", refundStatus: null }], store);

    await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    // Left in pending_payment it is selected by nothing: the settle job wants
    // Cancelled + "pending", and no other close reaches a refunded order (row 863
    // closes an abandoned one, not a pending_payment one).
    expect(store[0].status).toBe("Cancelled");
    expect(store[0].refundStatus).toBe("refunded");
  });

  it("still queues an order that has no refund on it when the write lands", async () => {
    // The control: the strict clause must not stop the ordinary close.
    const store: StoredOrder[] = [{ id: "o5", status: "pending_payment" }];
    const tx = racingTx([{ id: "o5" }], store);

    await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    expect(store[0].status).toBe("Cancelled");
    expect(store[0].refundStatus).toBe("pending");
    expect(store[0].refundNote).toContain("the refund is queued");
  });

  it("keeps the read's clause permissive, so a pending order still reaches the close", async () => {
    // The other control: the fix is on the writes. Narrowing the read would leave a
    // pending order in pending_payment for good.
    const tx = makeTx();
    tx.orders.findMany.mockImplementation(async ({ select }: any) => (select && select.id ? [] : []));

    await drainRefundObligationBySession(tx, { sessionId: "sess-1", caseId: "c1" });

    const read = tx.orders.findMany.mock.calls[0][0].where;
    expect(matchesRefundClause(read, { id: "o6", refundStatus: "pending" })).toBe(true);
    expect(matchesRefundClause(read, { id: "o2", refundStatus: "refunded" })).toBe(true);
    expect(matchesRefundClause(read, { id: "o4", refundStatus: "disputed" })).toBe(false);
  });
});
