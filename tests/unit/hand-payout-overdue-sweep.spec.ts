// The sweep's fourth pass: a decision that owes a hand payout, a day later, with nothing
// recorded.
//
// A hand payout made off-platform and never recorded leaves a case at `manual_pending` for
// ever - the settled marker never moves, no notice goes out, and nothing has a clock. The
// buyer is told when a payout IS recorded, so this pass is only about the never-recorded
// case, and the whole of its fix is one stamp on the case: no money column, no status, no
// close, no notice.
//
// The assertion that pins that argument is the last one in the first case: the order row is
// unchanged across the run. If a later edit makes this arm write the order, it reds.

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => false) }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  setFundsFrozen: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/reconciliation-queue", () => ({
  escalateReconciliation: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/case-unreadable-incidents", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/case-unreadable-incidents");
  return {
    ...actual,
    incidentIndexReady: jest.fn(async () => ({ ready: true })),
    reportUnreadableCase: jest.fn(async () => ({ status: "opened" })),
  };
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HAND_PAYOUT_OVERDUE_AFTER_MS,
  handPayoutOverdueWhere,
  runCaseSweep,
} from "../../apps/order-service/src/jobs/case-sweep.job";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-19T06:00:00.000Z");
const past = new Date(now.getTime() - DAY - 60 * 1000);
const inside = new Date(now.getTime() - 60 * 60 * 1000);

const order = {
  id: "order-1",
  refundedMinor: 10000,
  refundSettledMinor: 0,
  refundStatus: "manual_pending",
};

const caseRow = (over: Record<string, any>) => ({
  id: "case",
  orderId: "order-1",
  status: "decided",
  refundStatus: "manual_pending",
  decisionAmountMinor: 10000,
  decidedAt: past,
  handPayoutOverdueAt: null,
  ...over,
});

/**
 * Whether a row matches the clause it was queried with.
 *
 * The fake answers the `where` it is given rather than the order the calls arrive in, and it
 * reads the clause itself - the deadline, the amount, the statuses and the `unset` arms. A fake
 * that returned a fixed list, or one that decided "already stamped" from the row instead of from
 * the clause, passes with a wrong `where`: the filter is the thing this case is about, and a
 * filter that matches nothing is a feature that silently does nothing.
 */
const matches = (row: any, where: any): boolean => {
  for (const [key, value] of Object.entries(where ?? {})) {
    if (key === "AND") {
      const clauses: any[] = Array.isArray(value) ? value : [value];
      if (!clauses.every((clause) => matches(row, clause))) return false;
      continue;
    }
    if (key === "OR") {
      const arms: any[] = Array.isArray(value) ? value : [value];
      if (!arms.some((arm) => matches(row, arm))) return false;
      continue;
    }
    const cell = row[key];
    if (value instanceof Date) {
      if (!cell || new Date(cell).getTime() !== value.getTime()) return false;
      continue;
    }
    if (value && typeof value === "object") {
      const clause: any = value;
      if (clause.gt !== undefined && !(Number(cell ?? 0) > clause.gt)) return false;
      if (clause.lte !== undefined && !(cell && new Date(cell).getTime() <= new Date(clause.lte).getTime())) {
        return false;
      }
      if (clause.in !== undefined && !clause.in.includes(cell)) return false;
      if (clause.isSet === false && cell !== null && cell !== undefined) return false;
      if (clause.isSet === true && (cell === null || cell === undefined)) return false;
      // The clause answered for this key. Falling through to the identity compare below
      // would compare the cell against the clause object and match nothing - a filter that
      // returns no rows, which is the silent failure this whole case is about.
      continue;
    }
    if (value === null) {
      if (cell !== null && cell !== undefined) return false;
      continue;
    }
    if (cell !== value) return false;
  }
  return true;
};

const db = (cases: any[], orders: any[] = [order]) => ({
  order_cases: {
    findMany: jest.fn(async ({ where }: any) => cases.filter((row: any) => matches(row, where))),
    findUnique: jest.fn(async () => null),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const row = cases.find((candidate: any) => matches(candidate, where));
      if (!row) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
  },
  orders: {
    findMany: jest.fn(async () => []),
    findUnique: jest.fn(async () => null),
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 0 })),
  },
});

describe("a decision that owes a hand payout gets a clock, and the order is not touched", () => {
  it("stamps the case past its deadline and leaves the others alone", async () => {
    const cases = [
      caseRow({ id: "case-past" }),
      caseRow({ id: "case-inside", decidedAt: inside }),
      caseRow({ id: "case-no-amount", decisionAmountMinor: 0 }),
    ];
    const prisma = db(cases);
    const orderBefore = { ...order };

    const result = await runCaseSweep({ prisma, now, runId: "run-1" });

    expect(result.overdue).toEqual(["case-past"]);
    expect(cases.find((c) => c.id === "case-past")?.handPayoutOverdueAt).toEqual(now);
    expect(cases.find((c) => c.id === "case-inside")?.handPayoutOverdueAt).toBeNull();
    expect(cases.find((c) => c.id === "case-no-amount")?.handPayoutOverdueAt).toBeNull();

    // The write is the stamp and nothing else: no money column, no status, no close.
    expect(prisma.order_cases.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "case-past", status: "decided" }),
      data: { handPayoutOverdueAt: now },
    });

    // The order row is unchanged across the run - the assertion the clock's whole argument
    // rests on. A future edit that makes this arm write the order reds here.
    expect(prisma.orders.update).not.toHaveBeenCalled();
    expect(prisma.orders.updateMany).not.toHaveBeenCalled();
    expect(order).toEqual(orderBefore);
    expect(result.failed).toEqual([]);
  });

  it("stamps nothing on a second run", async () => {
    const cases = [caseRow({ id: "case-past" })];
    const prisma = db(cases);
    await runCaseSweep({ prisma, now, runId: "run-1" });
    const second = await runCaseSweep({ prisma, now, runId: "run-2" });
    expect(second.overdue).toEqual([]);
    expect(cases[0].handPayoutOverdueAt).toEqual(now);
  });

  it("misses a case whose decision moved after the page was read", async () => {
    // The claim pins the clock it read, so a second decision is not the case this run is
    // stamping: the mark would otherwise describe a decision that has been replaced.
    const cases = [caseRow({ id: "case-past" })];
    const prisma = db(cases);
    const read = prisma.order_cases.findMany;
    prisma.order_cases.findMany = jest.fn(async (args: any) => {
      const rows = await read(args);
      // The re-decision lands between the page read and the claim.
      cases[0].decidedAt = new Date(now.getTime() - 1000);
      return rows;
    });
    const result = await runCaseSweep({ prisma, now, runId: "run-1" });
    expect(result.overdue).toEqual([]);
    expect(cases[0].handPayoutOverdueAt).toBeNull();
  });

  it("records a claim that throws rather than losing the case", async () => {
    const cases = [caseRow({ id: "case-past" })];
    const prisma = db(cases);
    prisma.order_cases.updateMany = jest.fn(
      async (_args: any): Promise<{ count: number }> => {
        throw new Error("write conflict");
      },
    );
    const result = await runCaseSweep({ prisma, now, runId: "run-1" });
    expect(result.overdue).toEqual([]);
    expect(result.failed).toEqual([{ id: "case-past", step: "overdue", error: "write conflict" }]);
  });
});

describe("a second round", () => {
  it("re-stamps a re-decided case only after a fresh day", async () => {
    // The stamp belongs to the round it was written in. A reopen clears it and the next
    // decision starts a new clock, so the mark the sweep writes is never older than the
    // decision it describes - which is the defect this case exists for: a reopened case
    // decided again with a hand payout used to carry the first round's stamp, so the refund
    // queue printed "decided over a day ago" about a decision made minutes earlier, and the
    // sweep could not correct it because its page excludes a stamped row.
    //
    // The reopen's clear is driven for real: tests/unit/case-escalation-rounds.spec.ts runs
    // `reopenCase` and asserts the row comes back with `handPayoutOverdueAt: null`. The
    // decision's own clear is pinned below, because driving a whole decision to observe one
    // cleared field would test the fake rather than the writer.
    const cases = [caseRow({ id: "case-past" })];
    const prisma = db(cases);

    await runCaseSweep({ prisma, now, runId: "run-1" });
    expect(cases[0].handPayoutOverdueAt).toEqual(now);

    // Reopen, then decide again: what the two writers leave behind is a cleared stamp and a
    // new decision clock.
    const redecidedAt = new Date(now.getTime() + 60 * 60 * 1000);
    cases[0].handPayoutOverdueAt = null;
    cases[0].decidedAt = redecidedAt;

    // Inside the new decision's day: nothing to say about it.
    const insideTheDay = await runCaseSweep({
      prisma,
      now: new Date(redecidedAt.getTime() + 60 * 60 * 1000),
      runId: "run-2",
    });
    expect(insideTheDay.overdue).toEqual([]);
    expect(cases[0].handPayoutOverdueAt).toBeNull();

    // A day after the new decision, the clock starts again.
    const fresh = new Date(redecidedAt.getTime() + DAY + 60 * 1000);
    const pastTheDay = await runCaseSweep({ prisma, now: fresh, runId: "run-3" });
    expect(pastTheDay.overdue).toEqual(["case-past"]);
    expect(cases[0].handPayoutOverdueAt).toEqual(fresh);
  });

  it("writes the clear in the decision itself, so a re-decision cannot carry the old mark", () => {
    // A source pin, and the reason is stated rather than hidden: the decision path is a
    // transaction over a dozen collections, and a fake store that let it run would prove the
    // fake. What is asserted is the shape that matters - the write that sets `decidedAt` also
    // clears the round's stamp - and it throws with what to do when the shape moves.
    const source = readFileSync(
      join(process.cwd(), "apps/order-service/src/utils/case-decision.ts"),
      "utf8",
    );
    // The closing indentation is written `[ ]{8}` rather than eight spaces: a regex literal with
    // a run of spaces in it is `no-regex-spaces`, and this file is linted.
    const decisionWrite = /status: "decided",\s*decidedAt: now,([\s\S]*?)\n[ ]{8}\},/.exec(source);
    if (!decisionWrite) {
      throw new Error(
        'the decision\'s write no longer reads `status: "decided", decidedAt: now,`, so this case ' +
          "cannot see the object it pins. Read the new shape and assert the clear where it is now.",
      );
    }
    expect(decisionWrite[1]).toContain("handPayoutOverdueAt: null");
  });
});

describe("the deadline", () => {
  it("is one day, and the page reads it from decidedAt", () => {
    expect(HAND_PAYOUT_OVERDUE_AFTER_MS).toBe(DAY);
    const where = handPayoutOverdueWhere(now) as any;
    expect(new Date(where.decidedAt.lte).toISOString()).toBe(
      new Date(now.getTime() - DAY).toISOString(),
    );
    // Only a decided case: no writer of `closed` exists, so a mark must never land on a
    // status whose exit does not exist.
    expect(where.status).toBe("decided");
    expect(where.refundStatus).toBe("manual_pending");
    expect(where.decisionAmountMinor).toEqual({ gt: 0 });
  });
});
