// The job's own body, run the way the cron runs it: through `trackedRun`.
//
// Two failures live in this file and neither is visible in the sweep's return value.
//
// The first is the one a fake of the sweep can never show: the job hands the sweep
// `(stripe as any).disputes`, and a client without that member type-checks and then
// throws on the first payment. Read per payment, that is one warning and no stamp, every
// twenty minutes, with the run recorded as a success - so a sweep that stamps nothing
// looks exactly like a sweep with nothing to stamp. The body has to refuse it once.
//
// The second is the shape of the record. `trackedRun` writes Success for anything the
// body returns and Failed only for what it throws, and the dashboard reads that status
// and nothing else. A body that returns `{ details: { failed: true } }` is therefore
// recorded as a success carrying a field nothing reads, so a case that asserts the
// returned object pins that shape instead of the run an operator sees. These cases
// assert what reaches `recordJobRun`, which is what the dashboard reads.
//
// The sweep itself registers crons at import, so `scheduleJob` is stubbed to hand back
// the handler it is given: the exported job is then the same tracked run the cron calls.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  scheduleJob: (_name: string, _expression: string, handler: unknown) => handler,
}));

// The run's own record is the claim here, so it is a mock this file can read.
const mockRecordJobRun = jest.fn().mockResolvedValue(undefined);
jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  recordJobRun: (...args: unknown[]) => mockRecordJobRun(...args),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: () => ({ heartbeatMs: 60_000 }),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    // The sweep recomputes a landing stamp's loss figure from the ledger (row 2054), so the
    // double has to carry the model the recompute reads. Without it the recompute throws on a
    // row that names a loss, the run records Failed, and every other case here passes because
    // none of them lands a stamp on such a row.
    ledger_entries: { findMany: jest.fn() },
    // The repair pass reads the dispute records behind the ids an order names, to know whether each of them lost
    // anything and what the bank took.
    chargeback_disputes: { findMany: jest.fn() },
    reconciliation_work_items: { findUnique: jest.fn(), create: jest.fn() },
    $transaction: jest.fn(),
  },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));

jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

// One shared object, so a case can read what the job's own module-level logger said.
const mockJobLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockJobLogger,
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import prisma from "@packages/libs/prisma";
import { chargebackDisputeKeyOf } from "@packages/utils/seller-ledger";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
import { disputeStampSweepJob } from "../../apps/order-service/src/jobs/order-lifecycle.job";

// `scheduleJob` is stubbed above to hand back its handler, so the exported job is the
// tracked run itself. Its declared type is node-cron's ScheduledTask, which is the thing
// the stub replaced.
const runSweep = disputeStampSweepJob as unknown as () => Promise<void>;

const db = prisma as any;
const provider = stripe as any;

// The page read twice: the never-asked rows, then the rest of the page.
//
// The repair pass reads its own two pages first, through the same model, so the queue is a list the reader shifts
// from rather than a chain of `mockResolvedValueOnce` values the repair reads would eat.
const pageQueue: Array<Array<Record<string, unknown>>> = [];
const queued = (rows: Array<Record<string, unknown>>) => {
  pageQueue.length = 0;
  pageQueue.push(rows, []);
};

// The record the dashboard reads: the job id, and the run it wrote.
const recordedRun = () => {
  expect(mockRecordJobRun).toHaveBeenCalledTimes(1);
  const [jobId, run] = mockRecordJobRun.mock.calls[0];
  expect(jobId).toBe("order_dispute_stamp_sweep");
  return run as { status: string; error?: string; details?: Record<string, unknown> };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRecordJobRun.mockResolvedValue(undefined);
  pageQueue.length = 0;
  db.orders.findMany.mockImplementation(async (args: any) => {
    // The repair pass's pages are not the queue, and no case here has a crash to repair unless it says so.
    if (args?.where?.chargebackLossIds) return [];
    return pageQueue.shift() ?? [];
  });
  db.orders.updateMany.mockResolvedValue({ count: 0 });
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.chargeback_disputes.findMany.mockResolvedValue([]);
  provider.disputes = { list: jest.fn().mockResolvedValue({ data: [] }) };
});

describe("the dispute stamp sweep job", () => {
  it("records a failed run when the provider client carries no dispute reader", async () => {
    provider.disputes = undefined;

    await runSweep();

    const run = recordedRun();
    expect(run.status).toBe("Failed");
    expect(run.error).toContain("stripe.disputes");
    expect(mockJobLogger.error).toHaveBeenCalledWith(expect.stringContaining("stripe.disputes"));
    // Refused before a row is read, so no run can record "looked at 25, stamped 0" as a
    // success while the reader is missing.
    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(mockJobLogger.warning).not.toHaveBeenCalled();
  });

  it("records a failed run when every ask on the page was refused", async () => {
    queued([
      { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
      { id: "o2", paymentIntentId: "pi_2", refundStatus: "pending" },
    ]);
    provider.disputes.list = jest.fn().mockRejectedValue(new Error("provider down"));

    await runSweep();

    // A provider that has stopped answering reads on the dashboard exactly like a sweep
    // with nothing to stamp unless the run itself is recorded as a failure.
    const run = recordedRun();
    expect(run.status).toBe("Failed");
    expect(run.error).toContain("every one of the 2 payment(s) on this page could not be read");
    // Both rows were asked about and left, so both keep their place: the mark is the only
    // write, and it was made before the run was called a failure.
    expect(mockJobLogger.warning).toHaveBeenCalledTimes(2);
    expect(db.orders.updateMany).toHaveBeenCalledTimes(1);
  });

  it("records a success carrying the refused count when the provider refused only some of the asks", async () => {
    queued([
      { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
      { id: "o2", paymentIntentId: "pi_2", refundStatus: "pending" },
    ]);
    // The stamp matches one order, so the run has something to show for itself.
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    provider.disputes.list = jest.fn(async (params: { payment_intent?: string }) => {
      if (params.payment_intent === "pi_1") throw new Error("provider down");
      return { data: [{ id: "dp_2", status: "lost" }] };
    });

    await runSweep();

    // One payment was answered for, so the run did work and is not a failure; the count
    // says one ask was refused.
    const run = recordedRun();
    expect(run.status).toBe("Success");
    expect(run.details).toEqual({ looked: 2, stamped: 1, asked: 2, won: 0, failed: 1, repaired: 0, flagged: 0, cleared: 0 });
  });

  it("recomputes a landing stamp's loss figure from the ledger, and records a success", async () => {
    // The row the page returns, then the rest of the page (empty), then the prior read the sweep
    // makes per order to learn which disputes the row already names.
    queued([{ id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" }])
    // The legacy loss the row already carries: a figure, no ids, and the dispute it belongs to in the
    // scalar column. That column is the only identity such a row has, which is why the sweep names it
    // beside the one it stamps.
    pageQueue.push([
      {
        id: "o1",
        chargebackLossIds: [],
        chargebackDisputeId: "dp_1",
        chargebackLostMinor: 15000,
        chargebackLostAt: new Date("2026-12-01T00:00:00Z"),
      },
    ]);
    // The stamp lands, so there is something to recompute a figure for.
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    provider.disputes.list = jest.fn().mockResolvedValue({ data: [{ id: "dp_2", status: "lost" }] });
    // The debit the ledger already holds for that dispute: the figure is a sum over these, not a
    // number this sweep invents.
    db.ledger_entries.findMany.mockResolvedValue([
      { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_1"), amountMinor: 15000, direction: "debit" },
      { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" },
    ]);

    await runSweep();

    // The figure lands, guarded on the ids it summed: the legacy dispute id the row carried plus
    // the one this stamp named, and the sum of their two debits. Picked out of the writes by the
    // figure itself, because the stamp above it is the same model and the same verb.
    const figureWrites = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((args: any) => "chargebackLostMinor" in (args?.data ?? {}));
    expect(figureWrites).toEqual([
      {
        where: { id: "o1", chargebackLossIds: { equals: ["dp_1", "dp_2"] } },
        data: { chargebackLostMinor: 40000, chargebackLostAt: expect.any(Date) },
      },
    ]);
    // And the run is a success with nothing refused, which is what the dashboard reads.
    const run = recordedRun();
    expect(run.status).toBe("Success");
    expect(run.details).toEqual({ looked: 1, stamped: 1, asked: 1, won: 0, failed: 0, repaired: 0, flagged: 0, cleared: 0 });
  });

  it("names only the stamped dispute when the row carried no figure, and sums that one", async () => {
    // The other branch of the same arm: no legacy loss on the row, so there is no legacy id to name and the figure
    // is the stamped dispute's own debit. The sweep layer proves both branches here rather than leaning on the arm's
    // own spec for this one.
    queued([{ id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" }]);
    pageQueue.push([{ id: "o1", chargebackLossIds: [], chargebackDisputeId: null }]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    provider.disputes.list = jest.fn().mockResolvedValue({ data: [{ id: "dp_2", status: "lost" }] });
    db.ledger_entries.findMany.mockResolvedValue([
      { idempotencyKey: chargebackDisputeKeyOf("o1", "dp_2"), amountMinor: 25000, direction: "debit" },
    ]);

    await runSweep();

    const figureWrites = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((args: any) => "chargebackLostMinor" in (args?.data ?? {}));
    expect(figureWrites).toEqual([
      {
        where: { id: "o1", chargebackLossIds: { equals: ["dp_2"] } },
        data: { chargebackLostMinor: 25000, chargebackLostAt: expect.any(Date) },
      },
    ]);
    expect(recordedRun().status).toBe("Success");
  });
});
