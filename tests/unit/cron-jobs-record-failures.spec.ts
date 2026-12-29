// Row 402, the read half: the admin job list is the screen DEPLOY.md:368 sends
// an operator to, and it is served by admin-service, which never records a run.
// A job whose record could not be written shows there as "Never" - the same as a
// stopped job - so the failures that fell back to Mongo are reported beside the
// stats, and a read that fails says so instead of looking like good news.
const mockGetJobRecordFailures = jest.fn();

jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  getLastJobRun: jest.fn(async () => null),
  getJobHistory: jest.fn(async () => []),
  getJobRecordFailures: (...args: unknown[]) => mockGetJobRecordFailures(...args),
  getJobRegistry: jest.fn(async () => []),
  getRecordedJobIds: jest.fn(async () => []),
  // The controller reads the two lists through `readCronJobSources`, which keeps a failed
  // read as a fact instead of collapsing it into `[]` (row 2104). These cases drive the
  // real controller, so the mock has to answer it in terms of the same mocks they set up.
  readCronJobSources: jest.fn(async () => {
    const mod: any = jest.requireMock("@packages/libs/job-runs");
    return { registry: await mod.getJobRegistry(), recorded: await mod.getRecordedJobIds(), readError: null };
  }),
  // The tagged lookup the controller now asks for. Built from the same `getLastJobRun`
  // mock, so a case that stubs a null still reads as a job that never ran.
  getLastRunOfSchedule: jest.fn(async (id: string) => {
    const mod: any = jest.requireMock("@packages/libs/job-runs");
    const run = await mod.getLastJobRun(id);
    return run ? { state: "ran", jobId: id, run } : { state: "never_ran", jobId: id };
  }),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387),
  // so a mock of this module has to carry these two or every registered job
  // throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));

import { getAllCronJobs } from "../../apps/admin-service/src/controllers/cron-jobs";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetJobRecordFailures.mockResolvedValue({ rows: [], readError: null });
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it("reports the runs that could not be recorded beside the job list", async () => {
  mockGetJobRecordFailures.mockResolvedValueOnce({
    rows: [
      {
        jobId: "case_sweep",
        at: "2026-12-06T15:05:00.000Z",
        status: "Failed",
        droppedKeys: ["redisError", "startedAt"],
      },
    ],
    readError: null,
  });

  const res = makeRes();
  await getAllCronJobs({ query: {} } as any, res, jest.fn());

  const body = res.json.mock.calls[0][0];
  expect(body.success).toBe(true);
  expect(body.data.recordFailures.rows[0].jobId).toBe("case_sweep");
  expect(body.data.recordFailures.readError).toBeNull();
});

it("carries the read failure through, so a broken query is not shown as no failures", async () => {
  mockGetJobRecordFailures.mockResolvedValueOnce({ rows: [], readError: "mongo is down" });

  const res = makeRes();
  await getAllCronJobs({ query: {} } as any, res, jest.fn());

  const body = res.json.mock.calls[0][0];
  expect(body.data.recordFailures.readError).toBe("mongo is down");
});
