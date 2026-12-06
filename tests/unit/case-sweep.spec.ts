// The sweep's two jobs: a silent seller loses the case, and the frozen state is
// repaired in both directions. The query shapes are asserted too, because the
// dangerous version of this file is the one that decides a case whose money was
// never held, and that is a filter, not a line of code.

// The job module schedules a cron task when it loads; a real one keeps the test
// process alive after the last assertion.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => false) }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  setFundsFrozen: jest.fn(),
}));

const { setFundsFrozen } = require("../../apps/order-service/src/utils/case-decision");
const { unset } = require("@packages/libs/mongo/unset");
const {
  autoDecideWhere,
  autoDecideOrder,
  sweepAttemptClaimWhere,
  missingFreezeWhere,
  staleFreezeWhere,
  runCaseSweep,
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

  it("treats a never-written decidedAt as undecided, and leaves a given-up case out", () => {
    const where = autoDecideWhere(now);
    expect(where.AND).toEqual([unset("decidedAt"), unset("sweepGaveUpAt")]);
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
    // The claim the sweep takes before a decision. Defaults to winning it.
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  orders: { findMany: jest.fn(async () => orders), findUnique: jest.fn(async ({ where }: any) => orderLookup[where.id] ?? null) },
});

describe("a sweep decides the cases it is given and says which run did it", () => {

  it("decides each due case through the same path an admin uses", async () => {
    const decide = jest.fn(async () => ({ ok: true, alreadyDecided: false, amountMinor: 80_00, refundStatus: "refunded" }));
    const result = await runCaseSweep({ prisma: db([{ id: "case-1" }, { id: "case-2" }]), now, runId: "run-1", decide });
    expect(result.decided).toEqual(["case-1", "case-2"]);
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: "case-1",
        actorType: "system",
        outcome: "full_refund",
        reasonCode: "seller_silent",
        auto: true,
        note: "sweep run run-1",
      }),
    );
  });

  it("records a refusal instead of throwing when the decision path says no", async () => {
    const decide = jest.fn(async () => ({ ok: false, code: 409, reason: "decision_in_progress", message: "busy" }));
    const result = await runCaseSweep({ prisma: db([{ id: "case-1" }]), now, runId: "run-2", decide });
    expect(result.decided).toEqual([]);
    expect(result.refused).toEqual([{ caseId: "case-1", reason: "decision_in_progress" }]);
  });

  it("releases an order whose case is no longer open", async () => {
    const prisma = db([], [{ id: "order-1", openCaseId: "case-9" }], { "case-9": { id: "case-9", status: "decided", decidedAt: now } });
    const result = await runCaseSweep({ prisma, now, runId: "run-3", decide: jest.fn() });
    expect(result.released).toEqual(["order-1"]);
    expect(setFundsFrozen).toHaveBeenCalledWith({ orderId: "order-1", caseId: "case-9", frozen: false, now });
  });

  it("leaves a frozen order alone while its case is still open", async () => {
    const prisma = db([], [{ id: "order-1", openCaseId: "case-9" }], { "case-9": { id: "case-9", status: "awaiting_seller", decidedAt: null } });
    const result = await runCaseSweep({ prisma, now, runId: "run-4", decide: jest.fn() });
    expect(result.released).toEqual([]);
    expect(setFundsFrozen).not.toHaveBeenCalled();
  });
});

describe("the page a sweep reads", () => {
  it("orders never-tried cases first, then the oldest clock", () => {
    expect(autoDecideOrder()).toEqual([{ sweepAttemptedAt: "asc" }, { adminRequestDueAt: "asc" }]);
  });

  it("asks for the page in that order instead of taking whatever Mongo returns", async () => {
    const prisma = db([{ id: "case-1" }]);
    await runCaseSweep({ prisma, now, runId: "run-order", decide: jest.fn(async () => ({ ok: true })) });
    expect(prisma.order_cases.findMany.mock.calls[0][0].orderBy).toEqual(autoDecideOrder());
  });

  it("claims the attempt before the decision, carrying the count it read", async () => {
    const prisma = db([{ id: "case-1", sweepAttempts: 2 }]);
    await runCaseSweep({ prisma, now, runId: "run-claim", decide: jest.fn(async () => ({ ok: true })) });
    expect(prisma.order_cases.updateMany).toHaveBeenCalledWith({
      where: sweepAttemptClaimWhere("case-1", 2),
      data: { sweepAttempts: 3, sweepAttemptedAt: now },
    });
    // A case that has never been tried claims against the absent column, not null.
    expect(sweepAttemptClaimWhere("case-2", 0)).toEqual({
      id: "case-2",
      AND: [{ OR: [{ sweepAttempts: null }, { sweepAttempts: { isSet: false } }] }],
    });
  });

  it("counts an attempt for a case that refuses, so it goes to the back of the page", async () => {
    const prisma = db([{ id: "case-1" }]);
    const decide = jest.fn(async () => ({ ok: false, code: 409, reason: "bad_status", message: "no" }));
    const result = await runCaseSweep({ prisma, now, runId: "run-refused", decide });
    expect(result.refused).toEqual([{ caseId: "case-1", reason: "bad_status" }]);
    expect(prisma.order_cases.updateMany).toHaveBeenCalledTimes(1);
  });

  it("skips a case another run has claimed", async () => {
    const prisma = db([{ id: "case-1" }]);
    prisma.order_cases.updateMany.mockResolvedValue({ count: 0 });
    const decide = jest.fn();
    const result = await runCaseSweep({ prisma, now, runId: "run-lost", decide });
    expect(decide).not.toHaveBeenCalled();
    expect(result.decided).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it("leaves a case inside its backoff for a later run", async () => {
    const prisma = db([
      { id: "case-1", sweepAttempts: 3, sweepAttemptedAt: new Date(now.getTime() - 60 * 1000) },
    ]);
    const decide = jest.fn();
    await runCaseSweep({ prisma, now, runId: "run-backoff", decide });
    expect(decide).not.toHaveBeenCalled();
    expect(prisma.order_cases.updateMany).not.toHaveBeenCalled();
  });

  it("comes back to a case once its backoff has run", async () => {
    const prisma = db([
      { id: "case-1", sweepAttempts: 3, sweepAttemptedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000) },
    ]);
    const decide = jest.fn(async () => ({ ok: true }));
    await runCaseSweep({ prisma, now, runId: "run-due", decide });
    expect(decide).toHaveBeenCalled();
  });

  it("gives up on a case whose refusal cannot change, and records why", async () => {
    const prisma = db([{ id: "case-1" }]);
    const decide = jest.fn(async () => ({
      ok: false,
      code: 409,
      reason: "order_refund_blocked",
      message: "under dispute",
    }));
    const result = await runCaseSweep({ prisma, now, runId: "run-giveup", decide });
    expect(result.refused).toEqual([{ caseId: "case-1", reason: "order_refund_blocked" }]);
    expect(prisma.order_cases.updateMany).toHaveBeenCalledWith({
      where: { id: "case-1", AND: [unset("sweepGaveUpAt")] },
      data: { sweepGaveUpAt: now, sweepGaveUpReason: "order_refund_blocked" },
    });
  });

  it("keeps asking a case whose refusal can change", async () => {
    const prisma = db([{ id: "case-1" }]);
    const decide = jest.fn(async () => ({
      ok: false,
      code: 409,
      reason: "decision_in_progress",
      message: "busy",
    }));
    await runCaseSweep({ prisma, now, runId: "run-transient", decide });
    // Only the attempt claim was written: a transient refusal gets no give-up.
    expect(prisma.order_cases.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe("one write that fails does not take the repair with it", () => {
  it("keeps releasing the rest when one order will not unfreeze", async () => {
    setFundsFrozen.mockRejectedValueOnce(new Error("write conflict"));
    const prisma = db(
      [],
      [{ id: "order-1", openCaseId: "case-9" }, { id: "order-2", openCaseId: "case-8" }],
      {
        "case-9": { id: "case-9", status: "decided", decidedAt: now },
        "case-8": { id: "case-8", status: "closed", decidedAt: now },
      },
    );
    const result = await runCaseSweep({ prisma, now, runId: "run-394", decide: jest.fn() });
    expect(result.released).toEqual(["order-2"]);
    expect(result.failed).toEqual([{ id: "order-1", step: "release", error: "write conflict" }]);
  });

  it("still freezes the missing ones after a release failed", async () => {
    setFundsFrozen.mockRejectedValueOnce(new Error("write conflict"));
    const prisma = db(
      [],
      [{ id: "order-1", openCaseId: "case-9" }],
      { "case-9": { id: "case-9", status: "decided", decidedAt: now } },
      { "order-7": { id: "order-7", fundsFrozenAt: null } },
    );
    prisma.order_cases.findMany.mockImplementation(async ({ where }: any) =>
      where.status === "awaiting_seller" ? [] : [{ id: "case-7", orderId: "order-7" }],
    );
    const result = await runCaseSweep({ prisma, now, runId: "run-394b", decide: jest.fn() });
    expect(result.failed).toHaveLength(1);
    expect(result.frozen).toEqual(["case-7"]);
  });
});
