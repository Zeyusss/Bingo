// The reviewer's measured scenario, kept as a test: one paid session, three
// orders, two of them held by two different open cases. Deciding case-1 must close
// and queue the order no case holds, leave case-2's order exactly as it was, and
// keep the obligation alive so case-2's own decision can finish the job.
//
// The where clauses are applied here rather than asserted by shape. A stubbed
// updateMany returns whatever the test says and cannot tell a missing clause from
// a present one, which is how the version that closed case-2's order passed its
// own suite.
import { caseOwnsTheOrder, drainRefundObligation } from "../../apps/order-service/src/utils/refund-obligations";

type Row = Record<string, any>;

// Mongo semantics for the shapes this query uses: a field that was never written
// is absent, `null` matches absent or null, isSet tests presence.
const matches = (row: Row, clause: any): boolean => {
  const field = Object.keys(clause)[0];
  const cond = clause[field];
  const value = row[field];
  if (cond === null) return value === null || value === undefined;
  if (cond && typeof cond === "object" && "isSet" in cond) {
    return cond.isSet ? value !== undefined : value === undefined;
  }
  if (cond && typeof cond === "object" && "in" in cond) return cond.in.includes(value);
  if (cond && typeof cond === "object" && "not" in cond) return value !== cond.not;
  return value === cond;
};

const applyWhere = (rows: Row[], where: any): Row[] =>
  rows.filter((row) => {
    if (where.sessionId && row.sessionId !== where.sessionId) return false;
    if (where.status && !matches(row, { status: where.status })) return false;
    if (where.id && !matches(row, { id: where.id })) return false;
    for (const arm of where.AND ?? []) {
      if (!(arm.OR ?? []).some((clause: any) => matches(row, clause))) return false;
    }
    return true;
  });

it("closes only the order no case holds, and leaves the obligation for the other case", async () => {
  const rows: Row[] = [
    { id: "o1", sessionId: "sess-1", status: "pending_payment", openCaseId: "case-1", fundsFrozenAt: new Date() },
    { id: "o2", sessionId: "sess-1", status: "pending_payment", openCaseId: "case-2", fundsFrozenAt: new Date() },
    { id: "o3", sessionId: "sess-1", status: "pending_payment" },
  ];
  const obligation: Row = { id: "ob-1", sessionId: "sess-1", status: "held", drainOutcome: null };
  // o1 and o2 have had cases opened on them; o3 never has.
  const caseRows: Record<string, boolean> = { o1: true, o2: true };
  const closed: string[] = [];

  const tx = {
    orders: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = rows.find((r) => r.id === where.id);
        return row ? { sessionId: row.sessionId, stateVersion: 0 } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const matched = applyWhere(rows, where);
        matched.forEach((row) => {
          closed.push(row.id);
          Object.assign(row, data);
        });
        return { count: matched.length };
      }),
      findMany: jest.fn(async ({ where, select }: any) => {
        const matched = applyWhere(rows, where);
        return select && select.id
          ? matched.map((row) => ({ id: row.id }))
          : matched.map((row) => ({ openCaseId: row.openCaseId, fundsFrozenAt: row.fundsFrozenAt }));
      }),
    },
    // The cases still holding an order, with the state that decides it: an open case owns its
    // row, and so does a decided one that kept the money. A closed case owns nothing, which is
    // what row 726 is about.
    order_cases: {
      findMany: jest.fn(async ({ where }: any) => {
        const ids: string[] = where?.orderId?.in ?? [];
        return ids.filter((id) => caseRows[id]).map((orderId) => ({ orderId, status: "open", decisionOutcome: null }));
      }),
    },
    // The close appends one event per order it closes, in this same transaction.
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    refund_obligations: {
      findUnique: jest.fn(async () => ({ ...obligation })),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (where.status && obligation.status !== where.status) return { count: 0 };
        Object.assign(obligation, data);
        return { count: 1 };
      }),
    },
  };

  const first = await drainRefundObligation(tx, { orderId: "o1", caseId: "case-1", outcome: "no_refund" });

  // The order no case holds is closed and queued; the deciding order and the one
  // case-2 owns are not.
  expect(closed).toEqual(["o3"]);
  expect(rows.find((r) => r.id === "o2")).toMatchObject({
    status: "pending_payment",
    openCaseId: "case-2",
  });
  expect(rows.find((r) => r.id === "o2")!.refundStatus).toBeUndefined();
  expect(rows.find((r) => r.id === "o1")!.status).toBe("pending_payment");
  // Money is still held, so the row says held rather than settling.
  expect(first.outcome).toBe("held");
  expect(obligation).toMatchObject({ status: "held", drainOutcome: "held" });
  // A row that is waiting again must not read as though someone drained it.
  expect(obligation.drainedAt).toBeNull();
  expect(obligation.drainedByCaseId).toBeNull();

  // What case-1's decision wrote in the same transaction: the mark comes off the
  // order it decided, which is why that order is no longer "still held".
  Object.assign(rows.find((r) => r.id === "o1")!, { openCaseId: undefined, fundsFrozenAt: undefined });

  // Case-2 decides next. Its own order is the decision's to deal with - a
  // no_refund keeps that money - so the drain closes nothing more and settles the
  // row as nothing_owed rather than claiming a drain. What mattered is that the
  // row was still held when this decision arrived: had the first drain settled it,
  // this decision would have found a finished row and o2's session would have been
  // left with a held order nothing recorded.
  const second = await drainRefundObligation(tx, { orderId: "o2", caseId: "case-2", outcome: "no_refund" });

  expect(closed).toEqual(["o3"]);
  expect(second.outcome).toBe("nothing_owed");
  expect(obligation).toMatchObject({ status: "drained", drainOutcome: "nothing_owed" });
});

it("closes an order whose only case was closed without a decision (row 726)", async () => {
  // The blanket exclusion treated every order a case was ever opened on as another writer's for
  // good. A help request opened and then closed with no decision left its order out of every
  // later drain, so the obligation settled drained while the refund was never sent.
  // o0 is the order the case being decided owns, so the drain excludes it by id; o1 is the row
  // whose only case closed with no decision, and that is the one this row is about.
  const rows: Row[] = [
    { id: "o0", sessionId: "sess-1", status: "Paid", openCaseId: null },
    { id: "o1", sessionId: "sess-1", status: "pending_payment", openCaseId: null },
  ];
  const closed: string[] = [];
  const tx = {
    orders: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = rows.find((r) => r.id === where.id);
        return row ? { sessionId: row.sessionId, stateVersion: 0 } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const matched = applyWhere(rows, where);
        matched.forEach((row) => {
          closed.push(row.id);
          Object.assign(row, data);
        });
        return { count: matched.length };
      }),
      findMany: jest.fn(async ({ where, select }: any) => {
        const matched = applyWhere(rows, where);
        return select && select.id
          ? matched.map((row) => ({ id: row.id, refundStatus: row.refundStatus }))
          : matched.map((row) => ({ openCaseId: row.openCaseId, fundsFrozenAt: row.fundsFrozenAt }));
      }),
    },
    order_cases: {
      findMany: jest.fn(async ({ where }: any) => {
        const ids: string[] = where?.orderId?.in ?? [];
        // A closed case with no decision: nobody holds this order any more.
        return ids.map((orderId) => ({ orderId, status: "closed", decisionOutcome: null }));
      }),
    },
    order_events: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    refund_obligations: {
      findUnique: jest.fn(async () => ({ id: "ob-1", sessionId: "sess-1", status: "held", drainOutcome: null })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  await drainRefundObligation(tx as any, { orderId: "o0", caseId: "case-9" });

  // The order is closed *and queued for its refund*. The id alone would be satisfied by the
  // status-only close, which sends nothing; the queued write is the one that carries refundStatus
  // "pending", so pinning it here is what makes this case assert the half it names.
  expect(closed).toContain("o1");
  expect(rows.find((r) => r.id === "o1")).toMatchObject({
    status: "Cancelled",
    refundStatus: "pending",
  });
});

it("leaves an order whose case decided to keep the money (row 726)", async () => {
  // The other half of the rule: a decided no_refund is that decision's to settle, and a drain
  // that closed the order would queue a refund the decision refused. The exclusion is not gone,
  // it is narrowed.
  const rows: Row[] = [
    { id: "o0", sessionId: "sess-1", status: "Paid", openCaseId: null },
    { id: "o1", sessionId: "sess-1", status: "pending_payment", openCaseId: null },
  ];
  const closed: string[] = [];
  const tx = {
    orders: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = rows.find((r) => r.id === where.id);
        return row ? { sessionId: row.sessionId, stateVersion: 0 } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const matched = applyWhere(rows, where);
        matched.forEach((row) => {
          closed.push(row.id);
          Object.assign(row, data);
        });
        return { count: matched.length };
      }),
      findMany: jest.fn(async ({ where, select }: any) => {
        const matched = applyWhere(rows, where);
        return select && select.id
          ? matched.map((row) => ({ id: row.id, refundStatus: row.refundStatus }))
          : matched.map((row) => ({ openCaseId: row.openCaseId, fundsFrozenAt: row.fundsFrozenAt }));
      }),
    },
    order_cases: {
      findMany: jest.fn(async ({ where }: any) => {
        const ids: string[] = where?.orderId?.in ?? [];
        return ids.map((orderId) => ({ orderId, status: "decided", decisionOutcome: "no_refund" }));
      }),
    },
    order_events: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    refund_obligations: {
      findUnique: jest.fn(async () => ({ id: "ob-1", sessionId: "sess-1", status: "held", drainOutcome: null })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };

  const result = await drainRefundObligation(tx as any, { orderId: "o0", caseId: "case-8" });

  expect(closed).toEqual([]);
  expect(result.outcome).toBe("nothing_owed");
});

it("owns every status that can still hold the order, and a closed case only when it kept the money (row 726)", () => {
  // "closed" is a decided status in this repo (DECIDED in order-cancel-decision.ts), so a closed
  // case with a kept-money outcome owns its row exactly as a "decided" one does. The version that
  // asked only `status === "decided"` would have queued a refund against that decision.
  expect(caseOwnsTheOrder({ status: "closed", decisionOutcome: "no_refund" })).toBe(true);
  expect(caseOwnsTheOrder({ status: "closed", decisionOutcome: "replacement" })).toBe(true);
  expect(caseOwnsTheOrder({ status: "decided", decisionOutcome: "no_refund" })).toBe(true);
  // A closed case that decided to refund, or that never decided, holds nothing.
  expect(caseOwnsTheOrder({ status: "closed", decisionOutcome: "refund" })).toBe(false);
  expect(caseOwnsTheOrder({ status: "closed", decisionOutcome: null })).toBe(false);
  // In flight, and a reopened case comes back as "open".
  expect(caseOwnsTheOrder({ status: "open" })).toBe(true);
  expect(caseOwnsTheOrder({ status: "awaiting_seller" })).toBe(true);
  // Anything unclassified owns: a delayed refund is the safe error, sending money against a
  // decision is not.
  expect(caseOwnsTheOrder({})).toBe(true);
  expect(caseOwnsTheOrder({ status: "some_future_status" })).toBe(true);
});
