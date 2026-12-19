// Row A (found reviewing 573). The sweep's release read the marked-order list, read
// the case in a second query, and then released the mark with no guard. A reopen
// that commits between that case read and the release leaves an open case; the
// release then clears the order's mark anyway, and since a released case keeps its
// own fundsFrozenAt, the missing-freeze query never selects it again. This runs the
// real sweep and the real setFundsFrozen against a store with a reopen landing in
// exactly that window, and asserts the store never holds an open case whose order
// has no mark. The matcher below understands only the filter shapes the code uses;
// it is a model of the database's matching, not the database.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => false) }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight (row 290), which the cron dashboard reads, so a
  // mock of this module has to carry those two or every registered job throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
// The logger the sweep writes through, held so a line can be asserted rather than only
// the result object: this row was opened because a freeze that could never complete said
// nothing, and a log that can be deleted with the suite green is a log that will be.
const log = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => log }));

type Store = { case: any; order: any };

const match = (doc: any, where: any): boolean =>
  Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === "OR") return cond.some((w: any) => match(doc, w));
    if (key === "AND") return cond.every((w: any) => match(doc, w));
    const value = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("notIn" in cond) return !cond.notIn.includes(value);
      if ("in" in cond) return cond.in.includes(value);
      if ("not" in cond) return cond.not === null ? value != null : value !== cond.not;
      if ("isSet" in cond) return cond.isSet ? value !== undefined : value === undefined;
    }
    return cond === null ? value == null : value === cond;
  });

jest.mock("@packages/libs/prisma", () => {
  const g: any = global;
  const build = (state: () => Store) => ({
    order_cases: {
      update: jest.fn(async ({ data }: any) => Object.assign(state().case, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!g.__match(state().case, where)) return { count: 0 };
        Object.assign(state().case, data);
        return { count: 1 };
      }),
    },
    orders: {
      update: jest.fn(async ({ data }: any) => Object.assign(state().order, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!g.__match(state().order, where)) return { count: 0 };
        Object.assign(state().order, data);
        return { count: 1 };
      }),
    },
  });
  const prisma: any = {
    $transaction: jest.fn(async (fn: any) => {
      const staged = { case: { ...g.__store.case }, order: { ...g.__store.order } };
      const out = await fn(build(() => staged));
      g.__store = staged;
      return out;
    }),
  };
  return { __esModule: true, default: prisma };
});

const { runCaseSweep } = require("../../apps/order-service/src/jobs/case-sweep.job");

const g: any = global;
const T0 = new Date("2026-03-01T00:00:00Z");

beforeEach(() => {
  g.__match = match;
  // A decided case: its funds were released at decision, so the order is still
  // marked (the stale mark the sweep exists to clear) and the case keeps the
  // fundsFrozenAt it was opened with.
  g.__store = {
    case: { id: "case-1", orderId: "order-1", status: "decided", decidedAt: T0, fundsFrozenAt: T0, fundsReleasedAt: null },
    order: { id: "order-1", fundsFrozenAt: T0, openCaseId: "case-1" },
  } as Store;
});

// The sweep's own reads, with the reopen committing right after its case read.
const sweepDb = (reopenLandsAfterCaseRead: boolean) => ({
  order_cases: {
    findMany: jest.fn(async () => []),
    findUnique: jest.fn(async () => {
      const read = { ...g.__store.case };
      if (reopenLandsAfterCaseRead) {
        // The reopen commits: open again, decidedAt cleared, order marked.
        Object.assign(g.__store.case, { status: "open", decidedAt: null });
        Object.assign(g.__store.order, { fundsFrozenAt: new Date(), openCaseId: "case-1" });
      }
      return read;
    }),
  },
  orders: {
    findMany: jest.fn(async (arg: any) => (arg?.where?.openCaseId ? [{ ...g.__store.order }] : [])),
    findUnique: jest.fn(),
  },
});

describe("the sweep's release against a reopen that lands in its window", () => {
  it("never leaves an open case whose order has no mark", async () => {
    const result = await runCaseSweep({ prisma: sweepDb(true), now: new Date() });
    const { case: c, order } = g.__store as Store;

    expect(c.status === "open" && !order.fundsFrozenAt).toBe(false);
    expect(order.openCaseId).toBe("case-1");
    expect(result.released).toEqual([]);
  });

  it("still releases the mark of a case that stayed decided", async () => {
    const result = await runCaseSweep({ prisma: sweepDb(false), now: new Date() });
    const { case: c, order } = g.__store as Store;

    expect(result.released).toEqual(["order-1"]);
    expect(order.fundsFrozenAt).toBeNull();
    expect(order.openCaseId).toBeNull();
    expect(c.fundsReleasedAt).toBeInstanceOf(Date);
  });
});

describe("the sweep's freeze against a decision that lands in its window", () => {
  // The case is open and unmarked when the sweep reads it; a decision then commits
  // (status decided, decidedAt set, fundsReleasedAt stamped) before the freeze.
  const freezeDb = (decisionLandsAfterOrderRead: boolean) => ({
    order_cases: {
      findMany: jest.fn(async (arg: any) => (arg?.where?.status?.in ? [{ ...g.__store.case }] : [])),
      findUnique: jest.fn(),
    },
    orders: {
      // The freeze page's orders are read in one call now, and that is the read a
      // decision lands after, so the hook lives there rather than on a per-case read.
      findMany: jest.fn(async (arg: any) => {
        if (arg?.where?.openCaseId) return [];
        if (arg?.where?.id?.in) {
          const read = { ...g.__store.order };
          if (decisionLandsAfterOrderRead) {
            Object.assign(g.__store.case, { status: "decided", decidedAt: new Date(), fundsReleasedAt: T0 });
          }
          return [read];
        }
        return [];
      }),
      findUnique: jest.fn(),
    },
  });

  beforeEach(() => {
    g.__store = {
      case: { id: "case-1", orderId: "order-1", status: "open", decidedAt: null, fundsFrozenAt: undefined, fundsReleasedAt: undefined },
      order: { id: "order-1", fundsFrozenAt: null, openCaseId: null },
    } as Store;
  });

  it("does not erase the record that the case was released", async () => {
    const result = await runCaseSweep({ prisma: freezeDb(true), now: new Date() });
    const { case: c, order } = g.__store as Store;

    expect(c.fundsReleasedAt).toEqual(T0);
    expect(order.fundsFrozenAt).toBeNull();
    expect(result.frozen).toEqual([]);
  });

  it("still freezes a case that stayed open", async () => {
    const result = await runCaseSweep({ prisma: freezeDb(false), now: new Date() });
    const { case: c, order } = g.__store as Store;

    expect(result.frozen).toEqual(["case-1"]);
    expect(c.fundsFrozenAt).toBeInstanceOf(Date);
    expect(order.openCaseId).toBe("case-1");
  });
});

describe("the sweep's freeze against an order another case claims in its window", () => {
  // The case is open and unmarked and the order carries no mark when the sweep
  // reads them; a newer case B then claims the order's mark before the freeze
  // writes. setFundsFrozen writes A's case row first, then claims the order and
  // misses, and the claim throws CASE_ORDER_HELD so the caller's transaction rolls
  // A's case write back. Nothing has driven that throw through the real sweep.
  const claimedElsewhereDb = () => ({
    order_cases: {
      findMany: jest.fn(async (arg: any) => (arg?.where?.status?.in ? [{ ...g.__store.case }] : [])),
      findUnique: jest.fn(),
    },
    orders: {
      findMany: jest.fn(async (arg: any) => {
        if (arg?.where?.openCaseId) return [];
        if (arg?.where?.id?.in) {
          const read = { ...g.__store.order };
          // Case B takes the mark between the sweep's read and its write.
          Object.assign(g.__store.order, { fundsFrozenAt: T0, openCaseId: "case-B" });
          return [read];
        }
        return [];
      }),
      findUnique: jest.fn(),
    },
  });

  beforeEach(() => {
    g.__store = {
      case: { id: "case-A", orderId: "order-1", status: "open", decidedAt: null, fundsFrozenAt: undefined, fundsReleasedAt: undefined },
      order: { id: "order-1", fundsFrozenAt: null, openCaseId: null },
    } as Store;
  });

  it("reports the freeze as failed and leaves the other case's mark alone", async () => {
    const result = await runCaseSweep({ prisma: claimedElsewhereDb(), now: new Date() });
    const { case: c, order } = g.__store as Store;

    expect(result.failed).toEqual([
      expect.objectContaining({ id: "case-A", step: "freeze" }),
    ]);
    expect(result.frozen).toEqual([]);
    // The case write inside the transaction was rolled back by the throw.
    expect(c.fundsFrozenAt).toBeUndefined();
    // And the mark still belongs to the case that took it.
    expect(order.openCaseId).toBe("case-B");
    // The line, not only the result object: a freeze that cannot complete has to say so,
    // and the sweep's own log is where an operator sees it.
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("could not freeze the funds for case case-A"),
    );
    expect(log.error.mock.calls[0][0]).toContain("the next run retries");
  });
});
