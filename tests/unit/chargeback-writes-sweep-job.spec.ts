// The sweep's own body, run the way the cron runs it: through `trackedRun`.
//
// Two things live here and neither is visible in the sweep's return value. The first is the
// record: `trackedRun` writes Success for anything the body returns and Failed only for what
// it throws, and the dashboard reads that status and nothing else. So a page where every
// row failed has to throw, or a repair that repaired nothing reads on the dashboard exactly
// like a run with nothing to repair. The second is the sentence: the log line a person reads
// and the details the record keeps are built once, by `describeDisputeSweep`, so a run cannot
// say two different things in the two places anyone looks.
//
// The job module registers crons at import, so `scheduleJob` is stubbed to hand back the
// handler it is given: the exported job is then the same tracked run the cron calls.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  scheduleJob: (_name: string, _expression: string, handler: unknown) => handler,
}));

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
    orders: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
      // The decision write goes through the event writer, which reads the row to fold its
      // snapshot and reads it back for the sequence number.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 0, stateProjection: null }),
    },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    chargeback_disputes: { findMany: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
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

import { readFileSync } from "fs";
import { join } from "path";
import { acquireCronLock } from "@packages/libs/cron-lock";
import prisma from "@packages/libs/prisma";
import { disputeWritesSweepJob } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { describeDisputeSweep } from "../../apps/order-service/src/utils/chargeback-writes-sweep";

const db = prisma as any;

// `scheduleJob` is stubbed above to hand back its handler, so the exported job is the
// tracked run itself: these cases drive the real body against a mocked client, and assert
// what reaches `recordJobRun` rather than what the body returned.
const runSweep = disputeWritesSweepJob as unknown as () => Promise<void>;

const ORDER = { id: "o1", total: 250, refundStatus: null, shop: { sellerId: "seller-1" } };
const pendingRow = { orderId: "o1", disputeId: "dp_1", paymentIntentId: "pi_1", state: "lost" };

const recordedRun = () => {
  expect(mockRecordJobRun).toHaveBeenCalledTimes(1);
  const [jobId, run] = mockRecordJobRun.mock.calls[0];
  expect(jobId).toBe("order_dispute_writes_sweep");
  return run as { status: string; error?: string; details?: Record<string, unknown> };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRecordJobRun.mockResolvedValue(undefined);
  (acquireCronLock as jest.Mock).mockResolvedValue(true);
  db.chargeback_disputes.findMany.mockResolvedValue([]);
  db.chargeback_disputes.count.mockResolvedValue(0);
  db.chargeback_disputes.updateMany.mockResolvedValue({ count: 1 });
  db.orders.findMany.mockResolvedValue([ORDER]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  // The decision write runs in a transaction when the handle has one, and this double does:
  // hand the callback the same object so the writes land in the mocks the cases read.
  db.$transaction.mockImplementation(async (fn: any) => fn(transactionView(db)));
  db.order_events.create.mockImplementation(async (args: any) => args?.data ?? {});
});

describe("the dispute writes sweep job", () => {
  it("records the run with the same counts it logged", async () => {
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow]);
    db.chargeback_disputes.count.mockResolvedValueOnce(2).mockResolvedValueOnce(3);

    await runSweep();

    const described = describeDisputeSweep({
      looked: 1,
      completed: 1,
      alreadyMarked: 0,
      queued: 0,
      inGrace: 2,
      legacy: 3,
      unknown: [],
    });
    const run = recordedRun();
    expect(run.status).toBe("Success");
    expect(run.details).toEqual(described.details);
    // The sentence the record was built beside, not a second one written by hand.
    expect(mockJobLogger.info).toHaveBeenCalledWith(expect.stringContaining(described.sentence));
  });

  it("records a page where every row failed as a failed run, not as nothing to do", async () => {
    // The rows keep their marker and the next run tries again, but a success here would put
    // a repair that repaired nothing on the dashboard looking exactly like a quiet one.
    db.chargeback_disputes.findMany.mockResolvedValue([pendingRow]);
    db.orders.findMany.mockRejectedValue(new Error("orders read failed"));

    await runSweep();

    const run = recordedRun();
    expect(run.status).toBe("Failed");
    expect(run.error).toContain("all 1 decided dispute row(s)");
    expect(mockJobLogger.error).toHaveBeenCalledWith(expect.stringContaining("dp_1"));
  });

  it("records a run that repaired some rows and could not repair others as a success", async () => {
    // The repair did its work. The row it could not apply is logged with its ids, and it is
    // not the run's status: failing the run would hide the rows it fixed.
    db.chargeback_disputes.findMany.mockResolvedValue([
      pendingRow,
      { orderId: "o9", disputeId: "dp_9", paymentIntentId: "pi_9", state: "lost" },
    ]);
    db.orders.findMany
      .mockRejectedValueOnce(new Error("orders read failed"))
      .mockResolvedValueOnce([{ ...ORDER, id: "o9" }]);

    await runSweep();

    const run = recordedRun();
    expect(run.status).toBe("Success");
    expect(run.details).toEqual(
      expect.objectContaining({ looked: 2, completed: 1, queued: 1 }),
    );
  });

  it("records the read failing as a failed run", async () => {
    db.chargeback_disputes.findMany.mockRejectedValue(new Error("dispute read failed"));

    await runSweep();

    const run = recordedRun();
    expect(run.status).toBe("Failed");
    expect(run.error).toBe("dispute read failed");
  });

  it("does nothing at all when another instance holds the lock", async () => {
    (acquireCronLock as jest.Mock).mockResolvedValue(false);

    await runSweep();

    // Two sweeps would be safe - the marker write is conditional and the order writes are
    // guarded - but two sets of counters describing the same work is not a record anyone
    // reads.
    expect(acquireCronLock).toHaveBeenCalledWith("order-dispute-writes-sweep", expect.any(Number));
    expect(db.chargeback_disputes.findMany).not.toHaveBeenCalled();
    expect(mockRecordJobRun).not.toHaveBeenCalled();
  });

  it("is registered with its own name and cadence in the module the process imports", () => {
    // The wiring is the part that silently does nothing if it is wrong: a name the lock does
    // not share, or an expression that never fires, leaves a sweep whose own spec runs green
    // while production has no repair at all.
    const source = readFileSync(
      join(__dirname, "../../apps/order-service/src/jobs/order-lifecycle.job.ts"),
      "utf8",
    );
    expect(source).toContain("scheduleJob(\n  'order-dispute-writes-sweep',");
    expect(source).toContain("'*/15 * * * *'");
    expect(source).toContain("acquireCronLock('order-dispute-writes-sweep'");
    expect(source).toContain("trackedRun('order_dispute_writes_sweep'");
  });
});
