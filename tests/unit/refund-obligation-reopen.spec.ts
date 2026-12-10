// Row 1636. A chargeback loss can strand the refund it interrupted: the order's refund state
// goes to "disputed", the drain writes nothing to it, and `charge.dispute.funds_reinstated`
// clears the state and stops there. This spec is about the re-open that gives that refund a
// path back, and about the two ways it could go wrong: reaching a session this dispute never
// cleared, and running twice for the same reinstatement.
import { reopenRefundObligationForClearedLoss } from "../../apps/order-service/src/utils/refund-obligation-reopen";

const DISPUTE = "dp_1";

type State = {
  /** What the eligibility read answers: the orders the drain may still close. */
  eligible?: Array<{ id: string; sessionId: string }>;
  /** Orders a case was ever opened on. */
  cased?: string[];
  /** The session's obligation row as the drain reads it. */
  obligation?: { id: string; status: string } | null;
  /** What the re-open claim answers. 1 is "this delivery re-opened it". */
  reopenClaimCount?: number;
  /** What the drain's own claim answers. */
  drainClaimCount?: number;
};

const makeDb = (state: State = {}) => {
  const db: any = {
    orders: {
      findMany: jest.fn(async (args: any) => {
        // The eligibility read asks for the session; the drain asks for its candidates.
        if (args?.select?.sessionId) return state.eligible ?? [{ id: "o2", sessionId: "sess-1" }];
        if (args?.select?.id) return [{ id: "o2", refundStatus: null }];
        return [];
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ sessionId: "sess-1", stateVersion: 0 }),
    },
    order_cases: {
      findMany: jest.fn(async (args: any) =>
        args?.select?.orderId === true && args?.where?.orderId?.in
          ? (state.cased ?? []).map((orderId) => ({ orderId }))
          : [],
      ),
    },
    refund_obligations: {
      // The drain's read, then its claim.
      findUnique: jest.fn(async () => state.obligation ?? { id: "ob-1", status: "held" }),
      updateMany: jest.fn(async (args: any) => {
        const isReopen = args?.data?.reopenedByDisputeIds !== undefined;
        if (isReopen) return { count: state.reopenClaimCount ?? 1 };
        return { count: state.drainClaimCount ?? 1 };
      }),
    },
    order_events: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
  };
  return db;
};

const reopenClaims = (db: any) =>
  db.refund_obligations.updateMany.mock.calls
    .map((call: any) => call[0])
    .filter((args: any) => args?.data?.reopenedByDisputeIds !== undefined);

const drainClaims = (db: any) =>
  db.refund_obligations.updateMany.mock.calls
    .map((call: any) => call[0])
    .filter((args: any) => args?.data?.reopenedByDisputeIds === undefined);

describe("re-opening a refund obligation a reversed loss stranded", () => {
  it("re-opens the cleared order's session and lets the drain price it", async () => {
    const db = makeDb();
    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o2"],
      disputeId: DISPUTE,
    });

    // One re-open, then exactly one drain of that session.
    expect(reopenClaims(db)).toHaveLength(1);
    // Both arms. `isEmpty: true` is the rows whose list is present and empty (everything written
    // since the field existed) and it does not match an absent field (prisma/prisma#24604); the
    // negation is the rows where the field is absent, and it also matches an empty list. So the
    // negation is the arm that matches, and isEmpty is the arm that states the new rows' shape -
    // see the mutation note in the source: dropping the negation reddens a behaviour case, and
    // dropping isEmpty reddens only the shape witness below, no behaviour case.
    //
    // `isEmpty`, not `isSet: false`: the field is `String[] @default([])`, and isSet is a scalar
    // filter that Prisma refuses on an array before it reads a document, so isSet here threw on
    // every reinstatement. This assertion is a witness to which clause is written; it cannot
    // tell you whether the client accepts it, which is why the clause is also driven through a
    // validating client in optional-column-filters.spec.ts.
    expect(reopenClaims(db)[0].where).toEqual({
      sessionId: "sess-1",
      status: "drained",
      OR: [
        { reopenedByDisputeIds: { isEmpty: true } },
        { NOT: { reopenedByDisputeIds: { has: DISPUTE } } },
      ],
    });
    expect(reopenClaims(db)[0].data).toMatchObject({
      status: "held",
      reopenedByDisputeIds: { push: DISPUTE },
    });
    // The drain's claim, then its own stamp of the outcome it reached.
    expect(drainClaims(db)[0].where).toEqual({ id: "ob-1", status: "held" });
    expect(drainClaims(db)[1].data).toMatchObject({ status: "drained", drainOutcome: "drained" });
    expect(r.reopened).toEqual([{ sessionId: "sess-1", outcome: "drained" }]);
  });

  it("is idempotent by construction: a redelivery finds its dispute id already recorded", async () => {
    // The claim matches only a drained row this dispute has not already re-opened, so a
    // second delivery of the same reinstatement matches nothing and drains nothing.
    //
    // Read this with the first case, which is where the clause itself is asserted: a fake
    // cannot model Mongo's `$ne` on an array, so what is proved here is the caller's behaviour
    // when the claim loses, and what is proved there is that the clause which makes it lose is
    // on the write. Remove the clause and the first case goes red.
    const db = makeDb({ reopenClaimCount: 0 });
    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o2"],
      disputeId: DISPUTE,
    });

    expect(reopenClaims(db)).toHaveLength(1);
    expect(drainClaims(db)).toHaveLength(0);
    expect(r.reopened).toEqual([]);
    expect(r.skipped).toEqual([
      {
        orderId: "o2",
        why: "the session's obligation is not a drained row this dispute has not already re-opened",
      },
    ]);
  });

  it("is bound to the orders this decision cleared, never a scan of drained rows", async () => {
    const db = makeDb();
    await reopenRefundObligationForClearedLoss(db, { orderIds: ["o2"], disputeId: DISPUTE });

    const read = db.orders.findMany.mock.calls[0][0];
    expect(read.where.id).toEqual({ in: ["o2"] });
    // The drain's own criteria, asked before the row is touched.
    expect(read.where.status).toEqual({ in: ["pending_payment", "abandoned"] });
    expect(JSON.stringify(read.where.AND)).toContain("refundStatus");
  });

  it("leaves alone an order the drain could not close, and touches no obligation row", async () => {
    const db = makeDb({ eligible: [] });
    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o2"],
      disputeId: DISPUTE,
    });

    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r.reopened).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].orderId).toBe("o2");
  });

  it("leaves alone an order a case was ever opened on, because that money is the case's", async () => {
    const db = makeDb({ cased: ["o2"] });
    const r = await reopenRefundObligationForClearedLoss(db, {
      orderIds: ["o2"],
      disputeId: DISPUTE,
    });

    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r.skipped).toEqual([
      { orderId: "o2", why: "a case was opened on this order, so its money is the case's to settle" },
    ]);
  });

  it("does nothing at all when the decision cleared no orders", async () => {
    const db = makeDb();
    const r = await reopenRefundObligationForClearedLoss(db, { orderIds: [], disputeId: DISPUTE });

    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
    expect(r).toEqual({ reopened: [], skipped: [] });
  });
});
