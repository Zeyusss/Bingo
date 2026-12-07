// A paid session that completion refused while a case held the money leaves an
// obligation. The case's decision drains it. Every check here is on a named
// outcome, because the defect these rows keep finding is a drain that did
// nothing and reported success.
import { drainRefundObligation } from "../../apps/order-service/src/utils/refund-obligations";

const makeTx = () => ({
  orders: {
    findUnique: jest.fn().mockResolvedValue({ sessionId: "sess-1" }),
    updateMany: jest.fn().mockResolvedValue({ count: 2 }),
  },
  refund_obligations: {
    findUnique: jest.fn().mockResolvedValue({ id: "ob-1", status: "held" }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
});

const base = { orderId: "o1", caseId: "c1", decisionRefundedThisOrder: false };

describe("draining a refund obligation", () => {
  it("closes the session's remaining orders and queues their refund", async () => {
    const tx = makeTx();
    const r = await drainRefundObligation(tx, { ...base, outcome: "no_refund" });

    expect(r.outcome).toBe("drained");
    expect(tx.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { sessionId: "sess-1", status: { in: ["pending_payment", "abandoned"] } },
        data: expect.objectContaining({ status: "Cancelled", refundStatus: "pending" }),
      }),
    );
    expect(tx.refund_obligations.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "ob-1", status: "held" },
        data: expect.objectContaining({ status: "drained", drainOutcome: "drained" }),
      }),
    );
  });

  it("records nothing_owed, not a drain, when the session had nothing left to close", async () => {
    const tx = makeTx();
    tx.orders.updateMany.mockResolvedValue({ count: 0 });
    const r = await drainRefundObligation(tx, { ...base, outcome: "no_refund" });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.refund_obligations.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ drainOutcome: "nothing_owed" }) }),
    );
  });

  it("leaves the money where a fraud decision put it", async () => {
    const tx = makeTx();
    const r = await drainRefundObligation(tx, { ...base, outcome: "no_refund", reasonCode: "fraud" });

    expect(r.outcome).toBe("kept");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.refund_obligations.updateMany).not.toHaveBeenCalled();
  });

  it("leaves the money where a goods-received decision put it", async () => {
    const tx = makeTx();
    const r = await drainRefundObligation(tx, { ...base, outcome: "no_refund", reasonCode: "goods_received" });

    expect(r.outcome).toBe("kept");
    expect(tx.refund_obligations.updateMany).not.toHaveBeenCalled();
  });

  it("leaves the money where a replacement decision put it", async () => {
    // A replacement sends goods for the money, so returning it as well would pay
    // the buyer twice: the same reason goods_received is in the set, reached by
    // the outcome rather than by the reason it names.
    const tx = makeTx();
    const r = await drainRefundObligation(tx, { ...base, outcome: "replacement" });

    expect(r.outcome).toBe("kept");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(tx.refund_obligations.updateMany).not.toHaveBeenCalled();
  });

  it("does nothing when the session left no obligation", async () => {
    const tx = makeTx();
    tx.refund_obligations.findUnique.mockResolvedValue(null);
    const r = await drainRefundObligation(tx, { ...base, outcome: "full_refund", decisionRefundedThisOrder: true });

    expect(r.outcome).toBe("nothing_owed");
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("leaves the order the decision refunded alone", async () => {
    const tx = makeTx();
    await drainRefundObligation(tx, { ...base, outcome: "full_refund", decisionRefundedThisOrder: true });

    expect(tx.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { not: "o1" } }) }),
    );
  });

  it("loses the claim rather than draining a session twice", async () => {
    const tx = makeTx();
    tx.refund_obligations.updateMany.mockResolvedValue({ count: 0 });
    const r = await drainRefundObligation(tx, { ...base, outcome: "no_refund" });

    expect(r.outcome).toBe("nothing_owed");
  });
});
