// Row 402: a job record that could not be written was indistinguishable from a
// job that never ran. `recordJobRun` caught and ignored every error, so with
// Redis down the dashboard showed "Never" for a job running on every replica -
// the same thing it shows for a stopped job, in exactly the incident where an
// operator would go looking.
//
// It still must not throw: a Redis problem cannot break the job itself. The
// failure is counted, named in the log, and written to Mongo - the store the
// dashboard already reads - so it is visible from the process that did not run
// the job. A fallback that swallowed its own failure would leave us where we
// started with more code, so that path logs too.
const mockRedis = {
  sadd: jest.fn(),
  set: jest.fn(),
  lpush: jest.fn(),
  ltrim: jest.fn(),
  get: jest.fn(),
  lrange: jest.fn(),
};

const mockPrisma = {
  audit_logs: {
    create: jest.fn(),
    findMany: jest.fn(),
  },
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: mockRedis,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: mockPrisma,
}));

import fs from "fs";
import path from "path";

import {
  getJobRecordFailures,
  jobRunRecordHealth,
  publicJobRecordHealth,
  recordJobRun,
  resetJobRunRecordHealth,
} from "../../packages/libs/job-runs";

const run = {
  status: "Failed" as const,
  startedAt: "2026-12-06T15:00:00.000Z",
  durationMs: 42,
  error: "boom",
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  resetJobRunRecordHealth();
  mockRedis.sadd.mockResolvedValue(1);
  mockRedis.set.mockResolvedValue("OK");
  mockRedis.lpush.mockResolvedValue(1);
  mockRedis.ltrim.mockResolvedValue("OK");
  mockRedis.get.mockResolvedValue(null);
  mockRedis.lrange.mockResolvedValue([]);
  mockPrisma.audit_logs.create.mockResolvedValue({});
  mockPrisma.audit_logs.findMany.mockResolvedValue([]);
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it("does not throw when Redis rejects, and writes the failure where the dashboard can read it", async () => {
  mockRedis.set.mockRejectedValueOnce(new Error("redis is down"));

  await expect(recordJobRun("case_sweep", run)).resolves.toBeUndefined();

  expect(jobRunRecordHealth().writeFailures).toBe(1);
  expect(jobRunRecordHealth().lastWriteFailure?.jobId).toBe("case_sweep");

  expect(mockPrisma.audit_logs.create).toHaveBeenCalledTimes(1);
  const written = mockPrisma.audit_logs.create.mock.calls[0][0].data;
  expect(written.action).toBe("job.run_record_failed");
  expect(written.targetId).toBe("case_sweep");
  // writeAuditLog writes the column as null; the point is that we do not fill it
  // with the job id when targetId already carries it.
  expect(written.targetLabel).toBeNull();
  // Through safeAuditMetadata: the fixed word and the number survive, the Redis
  // message and the start time are dropped and named, so the row says a Redis
  // error existed without carrying text that can hold an endpoint.
  expect(written.metadata).toEqual({
    status: "Failed",
    durationMs: 42,
    droppedKeys: ["redisError", "startedAt"],
  });
  expect(JSON.stringify(written.metadata)).not.toContain("redis is down");
});

it("says so when the fallback fails too, instead of swallowing the second failure", async () => {
  mockRedis.set.mockRejectedValueOnce(new Error("redis is down"));
  mockPrisma.audit_logs.create.mockRejectedValueOnce(new Error("mongo is down too"));

  await recordJobRun("case_sweep", run);

  const messages = (console.error as jest.Mock).mock.calls.map((call) => String(call[0]));
  expect(messages.some((m) => m.includes("could not record the failed run of case_sweep"))).toBe(true);
  // writeAuditLog is best effort by design: it logs its own failure rather than
  // throwing, so a Mongo outage after a Redis outage still reaches the log.
  expect(messages.some((m) => m.includes("Failed to write audit log (job.run_record_failed)"))).toBe(true);
});

it("leaves both stores alone when the record is written", async () => {
  await recordJobRun("order_cleanup_abandoned", { ...run, status: "Success", error: undefined });

  expect(jobRunRecordHealth().writeFailures).toBe(0);
  expect(mockPrisma.audit_logs.create).not.toHaveBeenCalled();
  expect(mockRedis.set).toHaveBeenCalledWith(
    "cron:last:order_cleanup_abandoned",
    JSON.stringify({ ...run, status: "Success", error: undefined })
  );
});

// The half that makes the row worth anything: a record written during an outage
// has to be readable afterwards, from a process that did not run the job.
it("reads the failed records back, with the job, its status and what was dropped", async () => {
  mockPrisma.audit_logs.findMany.mockResolvedValue([
    {
      targetId: "case_sweep",
      createdAt: new Date("2026-12-06T15:05:00.000Z"),
      metadata: { status: "Failed", durationMs: 42, droppedKeys: ["redisError", "startedAt"] },
    },
  ]);

  const result = await getJobRecordFailures();

  expect(result.readError).toBeNull();
  expect(result.rows).toEqual([
    {
      jobId: "case_sweep",
      at: "2026-12-06T15:05:00.000Z",
      status: "Failed",
      droppedKeys: ["redisError", "startedAt"],
    },
  ]);
  expect(mockPrisma.audit_logs.findMany.mock.calls[0][0].where).toEqual({
    action: "job.run_record_failed",
  });
});

it("says the read failed rather than reporting an empty list as good news", async () => {
  mockPrisma.audit_logs.findMany.mockRejectedValueOnce(new Error("mongo is down"));

  const result = await getJobRecordFailures();

  expect(result.rows).toEqual([]);
  expect(result.readError).toBe("mongo is down");
});

// The counter is served from each service's /health, which is mounted before the
// internal token check and proxied by the gateway, so it is readable without
// auth. A Redis connect failure puts an internal host and port in its message,
// and that message must not travel with the count.
describe("the shape that can be served", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobRunRecordHealth();
    mockRedis.set.mockResolvedValue("OK");
    mockRedis.sadd.mockResolvedValue(1);
    mockPrisma.audit_logs.create.mockResolvedValue({});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it("keeps the count and the job, and leaves the failure message behind", async () => {
    mockRedis.set.mockRejectedValueOnce(
      new Error("connect ECONNREFUSED 10.0.3.17:6379")
    );

    await recordJobRun("case_sweep", run);

    // The message is still there for whoever reads the process, and in the audit
    // row; it is the served copy that drops it.
    expect(jobRunRecordHealth().lastWriteFailure?.error).toContain("10.0.3.17:6379");

    const served = publicJobRecordHealth();
    expect(served.writeFailures).toBe(1);
    expect(served.lastWriteFailure).toEqual({
      at: expect.any(String),
      jobId: "case_sweep",
    });
    expect(JSON.stringify(served)).not.toContain("10.0.3.17");
    expect(JSON.stringify(served)).not.toContain("6379");
  });

  it("serves a clean zero when nothing has been lost", () => {
    expect(publicJobRecordHealth()).toEqual({ writeFailures: 0, lastWriteFailure: null });
  });

  // The wiring, not the helper: a service that passed jobRunRecordHealth() to
  // /health would put the message back on an unauthenticated route.
  it("is what every service that records runs passes to /health", () => {
    const root = path.resolve(__dirname, "../..");
    for (const service of ["order-service", "product-service", "seller-service"]) {
      const source = fs.readFileSync(path.join(root, "apps", service, "src", "main.ts"), "utf8");
      expect(source).toContain("jobRecordHealth: publicJobRecordHealth()");
      expect(source).not.toContain("jobRecordHealth: jobRunRecordHealth()");
    }
  });
});
