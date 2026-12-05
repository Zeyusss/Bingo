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
const {
  autoDecideWhere,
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

  it("treats a never-written decidedAt as undecided, because null matches nothing on Mongo", () => {
    const where = autoDecideWhere(now);
    expect(where.AND).toEqual([{ OR: [{ decidedAt: null }, { decidedAt: { isSet: false } }] }]);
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

describe("a sweep decides the cases it is given and says which run did it", () => {
  const db = (cases: any[], orders: any[] = [], caseLookup: any = {}, orderLookup: any = {}) => ({
    order_cases: {
      findMany: jest.fn(async ({ where }: any) => {
        // The first call is the due list, the last is the missing-freeze list.
        if (where.status === "awaiting_seller") return cases;
        return [];
      }),
      findUnique: jest.fn(async ({ where }: any) => caseLookup[where.id] ?? null),
    },
    orders: { findMany: jest.fn(async () => orders), findUnique: jest.fn(async ({ where }: any) => orderLookup[where.id] ?? null) },
  });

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
