// The sweep's jobs: a seller's clock running out hands the case to an admin, and
// the frozen state is repaired in both directions.
//
// The dangerous version of this file is the one that decides a case whose money
// was never held, or one that decides anything at all - a clock that ends in money
// moving has to end at a person. That is a filter and a call, so the query shape
// and the injected escalation are both asserted here.

// The job module schedules a cron task when it loads; a real one keeps the test
// process alive after the last assertion.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => false) }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387), so a
  // mock of this module has to carry those two or every registered job throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
// The logger the sweep writes through, held so a line can be asserted and not only the
// result object: a warning nobody asserts is a warning that gets deleted.
const log = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => log }));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  setFundsFrozen: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/reconciliation-queue", () => ({
  // The reconciliation sweep's own reads are exercised in reconciliation-sweep.spec.ts;
  // here the queue is stubbed so the wrapper's status decision can be driven from a
  // result that carries one unreadable record.
  escalateReconciliation: jest.fn(),
}));

// The alert path's own reads and writes are proven against a disposable database in
// tests/integration/case-unreadable-incidents-live.spec.ts. What this file holds is the wiring: that
// an unreadable document reaches it, and that its outcome stays out of the sweep's `failed` list.
jest.mock("../../apps/order-service/src/utils/case-unreadable-incidents", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/case-unreadable-incidents");
  return {
    ...actual,
    incidentIndexReady: jest.fn(async () => ({ ready: true })),
    reportUnreadableCase: jest.fn(async ({ observation }: any) => ({
      caseId: observation.caseId,
      status: "opened",
    })),
  };
});

jest.mock("../../apps/order-service/src/utils/case-escalation", () => ({
  escalateCaseToAdmin: jest.fn(async () => ({ ok: true })),
  // The real sentence-builder: the sweep logs it, and a stub would let the log say
  // anything at all without a test noticing.
  refusalFollowUp: jest.requireActual("../../apps/order-service/src/utils/case-escalation").refusalFollowUp,
}));

const { setFundsFrozen, decideCase } = require("../../apps/order-service/src/utils/case-decision");
const { escalateCaseToAdmin } = require("../../apps/order-service/src/utils/case-escalation");
const { unset } = require("@packages/libs/mongo/unset");
const {
  freezePageWhere,
  markedOrderWhere,
  AUTO_DECIDE_BATCH,
  autoDecideWhere,
  autoDecideOrder,
  sweepAttemptClaimWhere,
  missingFreezeWhere,
  staleFreezeWhere,
  runCaseSweep,
  answeredCaseWhere,
} = require("../../apps/order-service/src/jobs/case-sweep.job");

const now = new Date("2026-03-05T09:00:00Z");

beforeEach(() => {
  jest.clearAllMocks();
});

describe("the sweep never decides a case whose money is not held", () => {
  it("asks only for cases past the seller's clock and frozen", () => {
    const where = autoDecideWhere(now);
    expect(where.status).toBe("awaiting_seller");
    expect(where.adminRequestDueAt).toEqual({ lte: now });
    expect(where.fundsFrozenAt).toEqual({ not: null });
  });

  it("treats a never-written decidedAt as undecided, and leaves a decided or escalated case out", () => {
    const where = autoDecideWhere(now);
    // The escalated arm is what keeps a case that already reached an admin from
    // reaching them again on every run: the stamp is written by the escalation, and
    // this query is the only reader that matters.
    expect(where.AND).toEqual([unset("decidedAt"), unset("escalatedAt")]);
  });

  it("asks for a case the old sweep gave up on, because the pass hands it to a person now", () => {
    // The stamp meant "a full refund can never apply here", which was the reasoning
    // of the pass that refunded. That pass escalates now, so a case it gave up on is
    // a case past its clock that nobody has seen - exactly what has to reach an
    // admin. Nothing writes the stamp any more, so keeping the clause would leave
    // every row the old sweep abandoned unreachable for good.
    expect(JSON.stringify(autoDecideWhere(now))).not.toContain("sweepGaveUpAt");
  });

  it("finds open cases with no freeze through both arms of the null test", () => {
    const where = missingFreezeWhere();
    expect(where.status.in).toContain("awaiting_seller");
    const arms = where.AND.flatMap((clause: any) => clause.OR);
    expect(arms).toEqual(
      expect.arrayContaining([
        { fundsFrozenAt: null },
        { fundsFrozenAt: { isSet: false } },
        { decidedAt: null },
        { decidedAt: { isSet: false } },
      ]),
    );
  });

  it("looks for frozen orders that still point at a case", () => {
    expect(staleFreezeWhere()).toEqual({ fundsFrozenAt: { not: null }, openCaseId: { not: null } });
  });
});

const db = (cases: any[], orders: any[] = [], caseLookup: any = {}, orderLookup: any = {}) => ({
  order_cases: {
    findMany: jest.fn(async ({ where }: any) => {
      // The first call is the due list, the last is the missing-freeze list.
      if (where.status === "awaiting_seller") return cases;
      return [];
    }),
    findUnique: jest.fn(async ({ where }: any) => caseLookup[where.id] ?? null),
    // The claim the sweep takes before escalating. Defaults to winning it.
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  orders: {
    // Two reads now: the marked orders, which the freeze page excludes, and the page's
    // own orders, which the loop reads instead of one per case. A fake that answered one
    // list to both would hide which read asked for what.
    findMany: jest.fn(async ({ where }: any) => {
      // Three reads, told apart by the clause rather than by the order of the calls:
      // the stale-freeze page asks for a freeze AND a mark, the marked read asks for a
      // mark alone, and the freeze page asks for the ids it is about to work on.
      if (where?.fundsFrozenAt && where?.openCaseId) {
        return orders.filter((order: any) => order.fundsFrozenAt && order.openCaseId);
      }
      if (where?.openCaseId) return orders.filter((order: any) => order.openCaseId);
      if (where?.id?.in) return orders.filter((order: any) => where.id.in.includes(order.id));
      return orders;
    }),
    findUnique: jest.fn(async ({ where }: any) => orderLookup[where.id] ?? null),
  },
});

describe("a sweep hands its due cases to an admin and decides nothing", () => {
  it("escalates each due case and refunds none of them", async () => {
    const escalate = jest.fn(async () => ({ ok: true }));
    const result = await runCaseSweep({ prisma: db([{ id: "case-1" }, { id: "case-2" }]), now, runId: "run-1", escalate });

    expect(result.escalated).toEqual(["case-1", "case-2"]);
    expect(escalate).toHaveBeenCalledWith(
      expect.objectContaining({ orderCase: expect.objectContaining({ id: "case-1" }), now, runId: "run-1" }),
    );
    // The thing this replaces: an automatic full refund with reasonCode
    // seller_silent, which moved money on a timer for a seller who could not
    // answer. Nothing in the sweep may reach the decision path.
    expect(decideCase).not.toHaveBeenCalled();
  });

  it("uses the escalation the module exports when none is injected", async () => {
    const prisma = db([{ id: "case-1" }]);
    await runCaseSweep({ prisma, now, runId: "run-default" });
    expect(escalateCaseToAdmin).toHaveBeenCalledWith(
      expect.objectContaining({ db: prisma, orderCase: expect.objectContaining({ id: "case-1" }) }),
    );
  });

  it("records a refusal instead of throwing when the escalation cannot be made", async () => {
    const escalate = jest.fn(async () => ({ ok: false, reason: "no_admin", message: "no admin account" }));
    const result = await runCaseSweep({ prisma: db([{ id: "case-1" }]), now, runId: "run-2", escalate });
    expect(result.escalated).toEqual([]);
    expect(result.refused).toEqual([{ caseId: "case-1", reason: "no_admin" }]);
  });

  it("keeps the rest of the run when one escalation throws", async () => {
    const escalate = jest
      .fn()
      .mockRejectedValueOnce(new Error("write conflict"))
      .mockResolvedValueOnce({ ok: true });
    const result = await runCaseSweep({ prisma: db([{ id: "case-1" }, { id: "case-2" }]), now, runId: "run-3", escalate });
    expect(result.refused).toEqual([{ caseId: "case-1", reason: "escalation_threw" }]);
    expect(result.escalated).toEqual(["case-2"]);
  });
});

describe("the page a sweep reads", () => {
  it("orders never-tried cases first, then the oldest clock", () => {
    expect(autoDecideOrder()).toEqual([{ sweepAttemptedAt: "asc" }, { adminRequestDueAt: "asc" }]);
  });

  it("asks for the page in that order instead of taking whatever Mongo returns", async () => {
    const prisma = db([{ id: "case-1" }]);
    await runCaseSweep({ prisma, now, runId: "run-order", escalate: jest.fn(async () => ({ ok: true })) });
    expect(prisma.order_cases.findMany.mock.calls[0][0].orderBy).toEqual(autoDecideOrder());
  });

  it("claims the attempt before escalating, carrying the count it read", async () => {
    const order: string[] = [];
    const prisma = db([{ id: "case-1", sweepAttempts: 2 }]);
    prisma.order_cases.updateMany.mockImplementation(async () => {
      order.push("claim");
      return { count: 1 };
    });
    const escalate = jest.fn(async () => {
      order.push("escalate");
      return { ok: true };
    });
    await runCaseSweep({ prisma, now, runId: "run-claim", escalate });

    expect(prisma.order_cases.updateMany).toHaveBeenCalledWith({
      where: sweepAttemptClaimWhere("case-1", 2),
      data: { sweepAttempts: 3, sweepAttemptedAt: now },
    });
    expect(order).toEqual(["claim", "escalate"]);
    // A case that has never been tried claims against the absent column, not null.
    expect(sweepAttemptClaimWhere("case-2", 0)).toEqual({
      id: "case-2",
      AND: [{ OR: [{ sweepAttempts: null }, { sweepAttempts: { isSet: false } }] }],
    });
  });

  it("counts an attempt for a case that refuses, so it goes to the back of the page", async () => {
    const prisma = db([{ id: "case-1" }]);
    const escalate = jest.fn(async () => ({ ok: false, reason: "already_escalated", message: "taken" }));
    const result = await runCaseSweep({ prisma, now, runId: "run-refused", escalate });
    expect(result.refused).toEqual([{ caseId: "case-1", reason: "already_escalated" }]);
    expect(prisma.order_cases.updateMany).toHaveBeenCalledTimes(1);
  });

  it("skips a case another run has claimed", async () => {
    const prisma = db([{ id: "case-1" }]);
    prisma.order_cases.updateMany.mockResolvedValue({ count: 0 });
    const escalate = jest.fn();
    const result = await runCaseSweep({ prisma, now, runId: "run-lost", escalate });
    expect(escalate).not.toHaveBeenCalled();
    expect(result.escalated).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it("does not escalate a case it could not claim", async () => {
    const prisma = db([{ id: "case-1" }]);
    prisma.order_cases.updateMany.mockRejectedValueOnce(new Error("write conflict"));
    const escalate = jest.fn();
    const result = await runCaseSweep({ prisma, now, runId: "run-claim-failed", escalate });
    expect(escalate).not.toHaveBeenCalled();
    expect(result.failed).toEqual([{ id: "case-1", step: "claim", error: "write conflict" }]);
  });

  it("leaves a case inside its backoff for a later run", async () => {
    const prisma = db([
      { id: "case-1", sweepAttempts: 3, sweepAttemptedAt: new Date(now.getTime() - 60 * 1000) },
    ]);
    const escalate = jest.fn();
    await runCaseSweep({ prisma, now, runId: "run-backoff", escalate });
    expect(escalate).not.toHaveBeenCalled();
    expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
  });

  it("comes back to a case once its backoff has run", async () => {
    const prisma = db([
      { id: "case-1", sweepAttempts: 3, sweepAttemptedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000) },
    ]);
    const escalate = jest.fn(async () => ({ ok: true }));
    await runCaseSweep({ prisma, now, runId: "run-due", escalate });
    expect(escalate).toHaveBeenCalled();
  });
});

describe("a case the seller answered still reaches a person", () => {
  it("escalates an answered case on the second pass, because open is not the due page", async () => {
    const prisma = db([]);
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt ? [{ id: "case-answered", status: "open", orderId: "order-1" }] : [],
    );
    const escalate = jest.fn(async () => ({ ok: true }));
    const result = await runCaseSweep({ prisma, now, runId: "run-answered", escalate });

    expect(escalate).toHaveBeenCalledWith(
      expect.objectContaining({ orderCase: expect.objectContaining({ id: "case-answered" }), kind: "seller_answered" }),
    );
    expect(result.escalated).toEqual(["case-answered"]);
    // The query that finds it: an answered case, still open, not yet handed over.
    expect(answeredCaseWhere(now)).toEqual({
      status: "open",
      sellerAnsweredAt: { gte: new Date(0) },
      AND: [unset("decidedAt"), unset("escalatedAt")],
    });
  });
});

describe("one write that fails does not take the repair with it", () => {
  it("keeps releasing the rest when one order will not unfreeze", async () => {
    setFundsFrozen.mockRejectedValueOnce(new Error("write conflict"));
    const prisma = db(
      [],
      // The stale page asks for a freeze and a mark, so the fixture carries both: the old
      // fake answered every orders read with the whole list and let a fixture that had
      // never been frozen pass as if it had.
      [
        { id: "order-1", openCaseId: "case-9", fundsFrozenAt: now },
        { id: "order-2", openCaseId: "case-8", fundsFrozenAt: now },
      ],
      {
        "case-9": { id: "case-9", status: "decided", decidedAt: now },
        "case-8": { id: "case-8", status: "closed", decidedAt: now },
      },
    );
    const result = await runCaseSweep({ prisma, now, runId: "run-394", escalate: jest.fn(async () => ({ ok: true })) });
    expect(result.released).toEqual(["order-2"]);
    expect(result.failed).toEqual([{ id: "order-1", step: "release", error: "write conflict" }]);
  });

  it("still freezes the missing ones after a release failed", async () => {
    setFundsFrozen.mockRejectedValueOnce(new Error("write conflict"));
    const prisma = db(
      [],
      [
        { id: "order-1", openCaseId: "case-9", fundsFrozenAt: now },
        { id: "order-7", fundsFrozenAt: null },
      ],
      { "case-9": { id: "case-9", status: "decided", decidedAt: now } },
      { "order-7": { id: "order-7", fundsFrozenAt: null } },
    );
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt ? [] : where.status === "awaiting_seller" ? [] : [{ id: "case-7", orderId: "order-7" }],
    );
    const result = await runCaseSweep({ prisma, now, runId: "run-394b", escalate: jest.fn(async () => ({ ok: true })) });
    expect(result.failed).toHaveLength(1);
    expect(result.frozen).toEqual(["case-7"]);
  });
});

// A case whose order will never carry its mark: the claim refuses on a terminal status or a
// missing order, so no pass can freeze it and the decision pass - which reads frozen orders -
// will never see it. It used to be retried every fifteen minutes forever, which is a money path
// that says nothing a person can act on. It is stamped once instead, and it still needs deciding.
describe("a case whose order will never carry its mark", () => {
  const held = (reason: string) =>
    Object.assign(new Error(`order order-1 cannot take case case-7: ${reason}`), {
      code: "CASE_ORDER_HELD",
      reason,
    });

  const pageWithOneCase = () => {
    const prisma = db([], [{ id: "order-1", fundsFrozenAt: null }], {}, { "order-1": { id: "order-1", fundsFrozenAt: null } });
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt ? [] : where.status === "awaiting_seller" ? [] : [{ id: "case-7", orderId: "order-1", status: "open" }],
    );
    return prisma;
  };

  it("leaves a case it has given up on off the freeze page", () => {
    expect(missingFreezeWhere().AND).toEqual(expect.arrayContaining([unset("freezeRefusedAt")]));
  });

  it("stamps the case once and says so, rather than retrying it every pass", async () => {
    setFundsFrozen.mockRejectedValueOnce(held("cancelled"));
    const prisma = pageWithOneCase();

    const result = await runCaseSweep({ prisma, now, runId: "run-strand", escalate: jest.fn(async () => ({ ok: true })) });

    expect(result.stranded).toEqual(["case-7"]);
    // Not a failure: the run did what it could, and the next run has nothing to retry.
    expect(result.failed).toEqual([]);
    expect(prisma.order_cases.updateMany).toHaveBeenCalledWith({
      where: { id: "case-7", AND: [unset("freezeRefusedAt")] },
      data: { freezeRefusedAt: now, freezeRefusedReason: "order_cancelled" },
    });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("case-7 cannot take its order's mark (order_cancelled)"));
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("still needs a person to decide it"));
  });

  it("says nothing when the stamp is already there, so a second pass is silent", async () => {
    setFundsFrozen.mockRejectedValueOnce(held("cancelled"));
    const prisma = pageWithOneCase();
    // The guarded stamp misses: another pass wrote it first.
    prisma.order_cases.updateMany.mockResolvedValue({ count: 0 });

    const result = await runCaseSweep({ prisma, now, runId: "run-strand-2", escalate: jest.fn(async () => ({ ok: true })) });

    expect(result.stranded).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("stamps an order that is not there at all as order_missing", async () => {
    // The state the queue's "order record is gone" sentence is written for. It used to be a silent
    // `continue`: the case stayed on the page and nothing said its order was missing.
    const prisma = db([], [], {}, {});
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt ? [] : where.status === "awaiting_seller" ? [] : [{ id: "case-7", orderId: "order-gone", status: "open" }],
    );

    const result = await runCaseSweep({ prisma, now, runId: "run-gone", escalate: jest.fn(async () => ({ ok: true })) });

    expect(result.stranded).toEqual(["case-7"]);
    expect(result.failed).toEqual([]);
    expect(prisma.order_cases.updateMany).toHaveBeenCalledWith({
      where: { id: "case-7", AND: [unset("freezeRefusedAt")] },
      data: { freezeRefusedAt: now, freezeRefusedReason: "order_missing" },
    });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("case-7 cannot take its order's mark (order_missing)"));
  });

  it("keeps retrying when the order is there, because a failed read is not an absent row", async () => {
    // `closed` covers two facts: a row that is gone, and a read that failed once and was swallowed
    // by case-decision's own catch. Only the first is permanent - a transient failure stamped as
    // permanent would strand a case the next pass could have frozen.
    setFundsFrozen.mockRejectedValueOnce(held("closed"));
    const prisma = db(
      [],
      [{ id: "order-1", fundsFrozenAt: null }],
      {},
      { "order-1": { id: "order-1", fundsFrozenAt: null } },
    );
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt ? [] : where.status === "awaiting_seller" ? [] : [{ id: "case-7", orderId: "order-1", status: "open" }],
    );

    const result = await runCaseSweep({ prisma, now, runId: "run-transient", escalate: jest.fn(async () => ({ ok: true })) });

    expect(result.stranded).toEqual([]);
    expect(result.failed).toEqual([{ id: "case-7", step: "freeze", error: "order order-1 cannot take case case-7: closed" }]);
    expect(prisma.order_cases.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ freezeRefusedAt: now }) }),
    );
  });

  it("keeps retrying a refusal that can clear, so a pending refund is not given up on", async () => {
    // `refund-pending` moves to `refunded` or `manual`, and `held-by-another-case` is the race
    // the page excludes on its next run. Stamping either would stop a case that could still be
    // frozen, so only the terminal two are stamped.
    setFundsFrozen.mockRejectedValueOnce(held("refund-pending"));
    const prisma = pageWithOneCase();

    const result = await runCaseSweep({ prisma, now, runId: "run-retry", escalate: jest.fn(async () => ({ ok: true })) });

    expect(result.stranded).toEqual([]);
    expect(result.failed).toEqual([{ id: "case-7", step: "freeze", error: "order order-1 cannot take case case-7: refund-pending" }]);
    expect(prisma.order_cases.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ freezeRefusedAt: now }) }),
    );
  });
});

// Two open cases on one order: the second can never take the mark. The sweep used to
// select it every run and skip it in silence - no log, no failed entry, nothing on any
// screen - which is a money path that quietly does nothing. It is off the page now, and
// the queue prints the reason.
describe("a case whose order another open case holds", () => {
  it("leaves that case off the freeze page, by the order's mark rather than a join", () => {
    expect(freezePageWhere([])).toEqual(missingFreezeWhere());
    const where = freezePageWhere(["order-1", "order-2"]);
    expect(where.orderId).toEqual({ notIn: ["order-1", "order-2"] });
    // The rest of the page is unchanged: still open, still undecided, still unfrozen.
    expect(where.status).toEqual(missingFreezeWhere().status);
    expect(markedOrderWhere()).toEqual({ openCaseId: { not: null } });
  });

  it("does not attempt a case whose order another open case holds", async () => {
    // The steady state, and the one the queue's sentence is about: the case is on the
    // order a marked case holds, so the freeze page leaves it out and the pass attempts
    // nothing. This fake applies the page's own `orderId: { notIn }` clause, so dropping
    // that clause from freezePageWhere reds here rather than only in the shape assertion.
    const prisma = db(
      [],
      [{ id: "order-1", openCaseId: "case-A", fundsFrozenAt: now }],
      { "case-A": { id: "case-A", status: "open", decidedAt: null } },
      { "order-1": { id: "order-1", openCaseId: "case-A", fundsFrozenAt: now } },
    );
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) => {
      if (where.sellerAnsweredAt) return [];
      if (where.status === "awaiting_seller") return [];
      const notIn: string[] = where.orderId?.notIn ?? [];
      return [{ id: "case-B", orderId: "order-1", status: "open" }].filter((row) => !notIn.includes(row.orderId));
    });

    const result = await runCaseSweep({ prisma, now, runId: "run-excluded", escalate: jest.fn(async () => ({ ok: true })) });

    expect(setFundsFrozen).not.toHaveBeenCalled();
    expect(result.failed).toEqual([]);
    expect(result.frozen).toEqual([]);
  });

  it("does not let a page of held cases starve the cases opened after them", async () => {
    // A held case has never taken a mark, so its own fundsFrozenAt is unset, so it sits
    // on this page - and stays there every run. A page that cannot leave held cases out
    // fills with them, and every case opened after them never has its funds frozen while
    // nothing says so. Twenty-five held cases is the whole page, so the freezable case
    // opened later is only reached if the exclusion is in the where clause.
    const openedAt = new Date(now.getTime() - 100000);
    const heldOrders = Array.from({ length: AUTO_DECIDE_BATCH }, (_, i) => ({
      id: `order-h${i}`,
      openCaseId: `case-h${i}`,
      fundsFrozenAt: now,
    }));
    const heldCases = heldOrders.map((order, i) => ({
      id: order.openCaseId,
      orderId: order.id,
      status: "open",
      decidedAt: null,
      openedAt: new Date(openedAt.getTime() + i),
    }));
    const freeOrder = { id: "order-free", openCaseId: null, fundsFrozenAt: null };
    const freeCase = { id: "case-free", orderId: "order-free", status: "open", decidedAt: null, openedAt: now };
    const allOrders = [...heldOrders, freeOrder];
    const allCases = [...heldCases, freeCase];

    const prisma = db([]);
    prisma.orders.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.fundsFrozenAt && where?.openCaseId) return [];
      if (where?.openCaseId) return allOrders.filter((order: any) => order.openCaseId);
      if (where?.id?.in) return allOrders.filter((order: any) => where.id.in.includes(order.id));
      return [];
    });
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.sellerAnsweredAt || where?.status === "awaiting_seller") return [];
      const notIn: string[] = where?.orderId?.notIn ?? [];
      return allCases
        .filter((row: any) => !notIn.includes(row.orderId))
        .sort((a: any, b: any) => a.openedAt.getTime() - b.openedAt.getTime())
        .slice(0, AUTO_DECIDE_BATCH);
    });
    setFundsFrozen.mockResolvedValue(true);

    const result = await runCaseSweep({ prisma, now, runId: "run-starve", escalate: jest.fn(async () => ({ ok: true })) });

    expect(result.frozen).toEqual(["case-free"]);
    expect(setFundsFrozen).toHaveBeenCalledWith(expect.objectContaining({ caseId: "case-free" }));
  });

  it("records the held refusal when the mark lands between the page and the loop", async () => {
    // The race the refusal was written for: the page was taken before the mark existed.
    const prisma = db(
      [],
      [{ id: "order-1", openCaseId: "case-A", fundsFrozenAt: now }],
      { "case-A": { id: "case-A", status: "open", decidedAt: null } },
      { "order-1": { id: "order-1", openCaseId: "case-A", fundsFrozenAt: now } },
    );
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt ? [] : where.status === "awaiting_seller" ? [] : [{ id: "case-B", orderId: "order-1", status: "open" }],
    );
    const result = await runCaseSweep({ prisma, now, runId: "run-held", escalate: jest.fn(async () => ({ ok: true })) });

    // Recorded, not skipped: the line names the case that holds the order.
    expect(result.failed).toEqual([
      { id: "case-B", step: "freeze", error: "order order-1 is held by another open case, so case case-B could not take its mark" },
    ]);
    expect(result.frozen).toEqual([]);
    // And nothing was written: the case cannot take the mark while another case has it.
    expect(setFundsFrozen).not.toHaveBeenCalled();
    // The line, not only the result object: this row was opened because a refusal that
    // could never clear said nothing anywhere a person would look.
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining("case-B could not take its mark"));
  });

  it("reads the page's orders once, not once per case", async () => {
    const prisma = db(
      [],
      [{ id: "order-1", fundsFrozenAt: null }, { id: "order-2", fundsFrozenAt: null }],
      {},
      {
        "order-1": { id: "order-1", fundsFrozenAt: null },
        "order-2": { id: "order-2", fundsFrozenAt: null },
      },
    );
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt
        ? []
        : where.status === "awaiting_seller"
          ? []
          : [{ id: "case-1", orderId: "order-1", status: "open" }, { id: "case-2", orderId: "order-2", status: "open" }],
    );
    await runCaseSweep({ prisma, now, runId: "run-batch", escalate: jest.fn(async () => ({ ok: true })) });

    const pageReads = prisma.orders.findMany.mock.calls.filter(([args]: any) => args?.where?.id?.in);
    expect(pageReads).toHaveLength(1);
    expect(pageReads[0][0].where).toEqual({ id: { in: ["order-1", "order-2"] } });
    expect(prisma.orders.findUnique).not.toHaveBeenCalled();
  });
});

describe("the run status answers whether the sweep did its work", () => {
  // The wrapper is driven through the registered cron tick, because the count it now
  // reads is the one runCaseSweep returns: a test of the mapping alone would stay green
  // if the wrapper went back to recording Success unconditionally.
  const jobRuns = require("@packages/libs/job-runs");
  const prismaModule = require("@packages/libs/prisma");
  // Captured here, at collection, because the file's beforeEach calls clearAllMocks and
  // would empty cron.schedule.mock.calls before any test could read them. The job module
  // registers its cron task when it loads, so the handler exists by the time this runs.
  const cronSchedule = require("node-cron").default.schedule.mock.calls;
  const caseSweepTick = cronSchedule.find(([expression]: any[]) => expression === "*/15 * * * *")?.[1];
  const reconciliationTick = cronSchedule.find(([expression]: any[]) => expression === "0 * * * *")?.[1];
  const tick = () => caseSweepTick;
  const reconciliation = require("../../apps/order-service/src/utils/reconciliation-queue");
  const cronLock = require("@packages/libs/cron-lock");
  const recordedRun = () => {
    const calls = jobRuns.recordJobRun.mock.calls;
    return calls[calls.length - 1]?.[1];
  };

  it("records Failed when a case's step threw, from the count the sweep already holds", async () => {
    const failing = db(
      [],
      [{ id: "order-1", openCaseId: "case-A", fundsFrozenAt: now }],
      { "case-A": { id: "case-A", status: "open", decidedAt: null } },
      { "order-1": { id: "order-1", openCaseId: "case-A", fundsFrozenAt: now } },
    );
    failing.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.sellerAnsweredAt ? [] : where.status === "awaiting_seller" ? [] : [{ id: "case-B", orderId: "order-1", status: "open" }],
    );
    Object.assign(prismaModule.default, failing);
    cronLock.acquireCronLock.mockResolvedValue(true);

    await tick()();

    expect(recordedRun()).toMatchObject({ status: "Failed" });
    expect(recordedRun().details.failed).toHaveLength(1);
  });

  it("records Success when nothing failed", async () => {
    const quiet = db([], [], {}, {});
    Object.assign(prismaModule.default, quiet);
    cronLock.acquireCronLock.mockResolvedValue(true);

    await tick()();

    expect(recordedRun()).toMatchObject({ status: "Success" });
    expect(recordedRun().details.failed).toEqual([]);
  });

  // The ruling, held by a case rather than by the comment above the call. An unreadable
  // record is not a failure of this run: it sits inside a designed waiting window on the
  // same clock as `waiting`, and it becomes a person's problem at the same hour a held
  // payment does - the sweep read what it could and escalated what it could not. So the
  // run stays green while the record waits. Reddening it here would punish the sweep for
  // noticing, and the exception is exactly the kind that gets copied by someone who reads
  // only the call site, so it needs a test that survives the comment being rewritten.
  it("keeps reconciliation_sweep green when a record could not be read, and reports the count", async () => {
    reconciliation.escalateReconciliation.mockResolvedValue({
      checked: 1,
      settled: [],
      escalated: ["intent-1"],
      waiting: 0,
      unreadable: 1,
    });
    cronLock.acquireCronLock.mockResolvedValue(true);

    await reconciliationTick();

    const last = jobRuns.recordJobRun.mock.calls[jobRuns.recordJobRun.mock.calls.length - 1];
    expect(last[0]).toBe("reconciliation_sweep");
    expect(last[1]).toMatchObject({ status: "Success", details: { unreadable: 1 } });
  });
});

describe("a page the sweep could not read", () => {
  // The row this closes: one `order_cases` document missing a required field makes the typed
  // read throw, and the sweep's page is ordered and limited, so the throw costs the page and the
  // same page is at the head next run. The two halves are pinned here - the page survives with
  // the document named, and the run reports that it covered fewer orders than it asked for.
  const conversionError = (field: string) =>
    Object.assign(
      new Error(
        `Error converting field "${field}" of expected non-nullable type "String", found incompatible value of "null".`,
      ),
      { code: "P2032" },
    );

  // The collection, behaving the way Prisma does rather than the way a fixture usually does: a
  // read that maps documents throws on the first it cannot convert, and a read that selects `id`
  // alone cannot throw on that document at all.
  const pageDb = (
    dueDocuments: any[],
    badFields: Record<string, string>,
    freezeDocuments: any[] = [],
    orders: any[] = [],
  ) => ({
    order_cases: {
      findMany: jest.fn(async ({ where, select, take }: any) => {
        let rows = where?.sellerAnsweredAt
          ? []
          : where?.status === "awaiting_seller"
            ? dueDocuments
            : // The overdue page is its own read: a decided case whose hand payout nothing has
              // recorded. It returns nothing here, because this fake's subject is the due and
              // freeze pages - and returning `freezeDocuments` for it would have put a freeze
              // document on a page this case never meant to model.
              where?.status === "decided"
              ? []
              : freezeDocuments;
        if (where?.id?.in) rows = rows.filter((row: any) => where.id.in.includes(String(row.id)));
        if (where?.id?.notIn) rows = rows.filter((row: any) => !where.id.notIn.includes(String(row.id)));
        if (typeof take === "number") rows = rows.slice(0, take);
        if (!select) {
          const bad = rows.find((row: any) => badFields[String(row.id)]);
          if (bad) throw conversionError(badFields[String(bad.id)]);
        }
        return rows.map((row: any) => (select ? { id: row.id } : { ...row }));
      }),
      findUnique: jest.fn(async () => null),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    orders: {
      findMany: jest.fn(async ({ where }: any) => {
        if (where?.fundsFrozenAt && where?.openCaseId) return [];
        if (where?.openCaseId) return [];
        if (where?.id?.in) return orders.filter((order: any) => where.id.in.includes(order.id));
        return [];
      }),
      findUnique: jest.fn(async ({ where }: any) => orders.find((order: any) => order.id === where.id) ?? null),
    },
  });

  it("keeps the readable cases, escalates the one behind the bad document, and names what it could not read", async () => {
    const escalate = jest.fn(async () => ({ ok: true }));
    // A full page with the bad document at its head, which is the shape the row is about: the page
    // is ordered and limited, so the case at the end of it is reached only if the read widens past
    // what it left out. Asserting the call shape instead would stay green with the page still one
    // case short - the reviewer's probe measured 26 rows with the widening against 25 without, and
    // this fixture is that arithmetic at the sweep's own batch size.
    const documents = [
      { id: "case-bad" },
      ...Array.from({ length: AUTO_DECIDE_BATCH + 1 }, (_, index) => ({ id: `case-${index}` })),
    ];
    const prisma = pageDb(documents, { "case-bad": "helpRequestId" });

    const result = await runCaseSweep({ prisma, now, runId: "run-unreadable", escalate });

    // The case the un-widened read never reaches, and the count the probe measured: 26 with the
    // widening, 25 without.
    expect(result.escalated).toContain(`case-${AUTO_DECIDE_BATCH}`);
    expect(result.escalated).toHaveLength(AUTO_DECIDE_BATCH + 1);
    expect(result.escalated).not.toContain("case-bad");
    expect(result.unreadable).toEqual([{ step: "due", id: "case-bad", field: "helpRequestId" }]);
    // The line, not only the result: a person reading the log has to be able to find the
    // document and know what is wrong with it.
    const logged = log.error.mock.calls.map(([line]: any[]) => String(line)).join("\n");
    expect(logged).toContain("case-bad");
    expect(logged).toContain("helpRequestId");
  });

  it("does the same on the freeze page, so one bad document cannot stop a freeze", async () => {
    // All three page reads go through the same reader; a cut that guarded only the due page
    // would leave the freeze repair blind, and that repair is what stops an order sitting
    // frozen forever behind a closed case.
    const order = { id: "order-1", fundsFrozenAt: null, openCaseId: null };
    const prisma = pageDb(
      [],
      { "case-bad-freeze": "helpRequestId" },
      [
        { id: "case-free", orderId: "order-1", status: "open", decidedAt: null, openedAt: now },
        { id: "case-bad-freeze" },
      ],
      [order],
    );

    const result = await runCaseSweep({
      prisma,
      now,
      runId: "run-freeze-unreadable",
      escalate: jest.fn(async () => ({ ok: true })),
    });

    expect(result.frozen).toEqual(["case-free"]);
    expect(result.unreadable).toEqual([{ step: "freeze", id: "case-bad-freeze", field: "helpRequestId" }]);
  });

  // Driven through the registered cron tick, because the status has to come from the result the
  // sweep returns: a test of the mapping alone would stay green if the wrapper stopped counting
  // what the page could not read.
  const jobRuns = require("@packages/libs/job-runs");
  const prismaModule = require("@packages/libs/prisma");
  const cronLock = require("@packages/libs/cron-lock");
  const cronSchedule = require("node-cron").default.schedule.mock.calls;
  const caseSweepTick = cronSchedule.find(([expression]: any[]) => expression === "*/15 * * * *")?.[1];

  const incidents = require("../../apps/order-service/src/utils/case-unreadable-incidents");

  it("opens an alert for each unreadable case, and leaves the failed list to the steps that failed", async () => {
    incidents.reportUnreadableCase.mockClear();
    const prisma = pageDb([{ id: "case-bad" }], { "case-bad": "helpRequestId" });

    const result = await runCaseSweep({
      prisma,
      now,
      runId: "run-alert",
      escalate: jest.fn(async () => ({ ok: true })),
    });

    expect(incidents.reportUnreadableCase).toHaveBeenCalledTimes(1);
    expect(result.incidentAlerts.opened).toEqual(["case-bad"]);
    // The two lists mean two things: `failed` is what this run has to retry, and an incident is a
    // person's work. An alert that leaked into `failed` would make the sweep retry a notice.
    expect(result.failed).toEqual([]);
  });

  it("says the alert could not be opened when the collection has no unique index, and keeps sweeping", async () => {
    incidents.reportUnreadableCase.mockClear();
    incidents.incidentIndexReady.mockResolvedValueOnce({
      ready: false,
      reason: "the unique index on (caseId, repairEventId) is not in the database",
    });
    const escalate = jest.fn(async () => ({ ok: true }));
    const prisma = pageDb(
      [{ id: "case-bad" }, { id: "case-ok", status: "open", adminRequestDueAt: now }],
      { "case-bad": "helpRequestId" },
    );

    const result = await runCaseSweep({ prisma, now, runId: "run-noindex", escalate });

    // Visible, in its own field, naming the reason: the run does not silently skip the alert.
    expect(result.incidentAlerts.failed.map((entry: any) => entry.caseId)).toEqual(["case-bad"]);
    expect(result.incidentAlerts.failed[0].error).toContain("unique index");
    // Not a processing failure, and nothing was written to the incident collection.
    expect(result.failed).toEqual([]);
    expect(incidents.reportUnreadableCase).not.toHaveBeenCalled();
    // And the rest of the page still ran.
    expect(result.escalated).toContain("case-ok");
  });

  it("stamps each page's alert with that page's own read time, not the run's start", async () => {
    // The stamp the alert carries is the moment that page was read, and a repair can land between
    // two pages of one run. Stamped with the run's start, the second page's break would be dated
    // before a repair that came between them - hiding a recurrence, or closing a row it should not.
    const t0 = new Date("2026-12-15T12:00:00.000Z");
    const t1 = new Date("2026-12-15T12:00:07.000Z");
    jest.useFakeTimers({ now: t0 });
    incidents.reportUnreadableCase.mockClear();

    const conversionError = () =>
      Object.assign(
        new Error('Error converting field "helpRequestId" of expected non-nullable type "String", found incompatible value of "null".'),
        { code: "P2032" },
      );

    let reads = 0;
    const prisma = {
      order_cases: {
        findMany: jest.fn(async ({ orderBy, select }: any) => {
          reads += 1;
          // The clock moves during the run, after the first page has been stamped and before the
          // second page is read: that is the window a repair can land in.
          if (reads === 2) jest.setSystemTime(t1);
          // The freeze page is not part of this: it reads nothing, so the run reports two pages.
          // The overdue page is not either, and it is told apart by its own clock.
          if (orderBy?.openedAt) return [];
          if (orderBy?.decidedAt) return [];
          if (!select) throw conversionError();
          return orderBy?.sellerAnsweredAt ? [{ id: "case-answered" }] : [{ id: "case-due" }];
        }),
        findUnique: jest.fn(async () => null),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      orders: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
    };

    try {
      await runCaseSweep({ prisma, now: t0, runId: "run-clock", escalate: jest.fn(async () => ({ ok: true })) });
    } finally {
      jest.useRealTimers();
    }

    const calls = incidents.reportUnreadableCase.mock.calls.map(([input]: any[]) => ({
      at: new Date(input.now).toISOString(),
      step: input.observation?.step,
    }));
    expect(calls).toEqual([
      { at: t0.toISOString(), step: "due" },
      { at: t1.toISOString(), step: "answered" },
    ]);
  });

  it("records the run as Failed when a page it could not read left a case unlooked-at", async () => {
    const prisma = pageDb([{ id: "case-bad" }], { "case-bad": "helpRequestId" });
    Object.assign(prismaModule.default, prisma);
    cronLock.acquireCronLock.mockResolvedValue(true);

    await caseSweepTick();

    const calls = jobRuns.recordJobRun.mock.calls;
    const recorded = calls[calls.length - 1]?.[1];
    expect(recorded).toMatchObject({ status: "Failed" });
    expect(recorded.details.unreadable).toEqual([{ step: "due", id: "case-bad", field: "helpRequestId" }]);
  });
});
