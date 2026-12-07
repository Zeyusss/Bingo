// A paid session that completion refused while a case held the money leaves an
// obligation. The case's decision drains it. Every check here is on a named
// outcome or on the clause the close carries, because the defects these rows keep
// finding are a drain that did nothing and reported success, and a close that
// hands another case's order to the refund queue.
import {
  drainRefundObligation,
  drainRefundObligationBySession,
} from "../../apps/order-service/src/utils/refund-obligations";
import { noCaseHoldsTheMoney } from "../../apps/order-service/src/utils/case-rules";

type State = { candidates?: Array<{ id: string }>; left?: any[]; cased?: string[] };

const makeTx = (state: State = {}) => ({
  orders: {
    findUnique: jest.fn().mockResolvedValue({ sessionId: "sess-1" }),
    // Two reads: the orders this drain may close, then what is still held.
    findMany: jest.fn(async ({ select }: any) =>
      select && select.id ? (state.candidates ?? [{ id: "o3" }]) : (state.left ?? []),
    ),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  order_cases: {
    findMany: jest.fn(async () => (state.cased ?? []).map((orderId) => ({ orderId }))),
  },
  refund_obligations: {
    findUnique: jest.fn().mockResolvedValue({ id: "ob-1", status: "held" }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
});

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
    expect(closeWhere.AND).toEqual(noCaseHoldsTheMoney().AND);
    // And on the read that decides what may be closed at all, so a held order is
    // never even a candidate.
    expect(tx.orders.findMany.mock.calls[0][0].where.AND).toEqual(noCaseHoldsTheMoney().AND);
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

  it("never closes the order the decision decided, even when it refunded nothing", async () => {
    // reasonCode is free text, so a no_refund for a reason the closed set does not
    // name must not turn into a refund of the very order the decision was about.
    const tx = makeTx();
    await drainRefundObligation(tx, { ...base });

    // The candidate read excludes it, and so does the close itself.
    expect(tx.orders.findMany.mock.calls[0][0].where.id).toEqual({ not: "o1" });
    expect(tx.orders.updateMany.mock.calls[0][0].where.id).toEqual({ in: ["o3"] });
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
    expect(closeWhere.AND).toEqual(noCaseHoldsTheMoney().AND);
    expect(tx.orders.findMany.mock.calls[0][0].where.AND).toEqual(noCaseHoldsTheMoney().AND);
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
