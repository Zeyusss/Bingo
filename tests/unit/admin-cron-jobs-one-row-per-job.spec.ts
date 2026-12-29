// The admin cron page listed every job twice.
//
// Row 499. A service schedules a job under the name the registry publishes
// (`order-mark-abandoned`, hyphenated) and the job records its runs under the id
// it was written with (`order_mark_abandoned`, underscored). The page unioned the
// registry with every recorded id, so each job appeared twice: once with its name
// and no schedule, once with a schedule, no name, and marked as if its service had
// stopped registering it.
//
// These drive the real controller with a registry and a run record in the two
// spellings and read the rows it returns.
jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  getJobRegistry: jest.fn(),
  getRecordedJobIds: jest.fn(),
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
  getLastJobRun: jest.fn(),
  getJobHistory: jest.fn().mockResolvedValue([]),
  readJobHistory: jest.fn().mockResolvedValue({ runs: [], readFailed: false }),
  getJobRecordFailures: jest.fn().mockResolvedValue([]),
  // The real one, not a stub: the row's status word now depends on it (row 1387),
  // and a stub here would let these cases pass while the page said nothing true
  // about a job that stopped.
  jobRunOverdue: (input: any) =>
    jest.requireActual("@packages/libs/job-runs").jobRunOverdue(input),
  // Nothing is in flight in these cases; they are about joining two spellings of
  // one job's id.
  getJobStartedAt: jest.fn(async () => null),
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
  // The join between a schedule's name and the name its runs are recorded under is the
  // real one: these cases are about that join, and a stub would let them pass while the
  // page put one job in two rows again.
  canonicalJobId: (id: string) =>
    jest.requireActual("@packages/libs/job-runs").canonicalJobId(id),
}));
jest.mock("@packages/middleware/params", () => ({
  __esModule: true,
  pathParam: (req: any, key: string) => req?.params?.[key],
}));

import {
  getJobHistory,
  readJobHistory,
  getJobRecordFailures,
  getJobRegistry,
  getLastJobRun,
  getRecordedJobIds,
} from "@packages/libs/job-runs";
import {
  getAllCronJobs,
  getCronJobDetails,
} from "../../apps/admin-service/src/controllers/cron-jobs";

const detailsRequest = (spelling: string) =>
  ({ params: { jobId: spelling }, user: { id: "admin-1" } } as any);

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const REGISTRY = [
  { id: "order-mark-abandoned", expression: "*/15 * * * *", service: "order-service" },
  { id: "case-sweep", expression: "*/5 * * * *", service: "order-service" },
  { id: "cart-daily-reminder", expression: "0 10 * * *", service: "product-service" },
];

const RECORDED = [
  "order_mark_abandoned",
  "case_sweep",
  "abandoned_cart_daily_reminder",
];

beforeEach(() => {
  jest.clearAllMocks();
  (getJobRegistry as jest.Mock).mockResolvedValue(REGISTRY);
  (getRecordedJobIds as jest.Mock).mockResolvedValue(RECORDED);
  (getJobRecordFailures as jest.Mock).mockResolvedValue([]);
  (getJobHistory as jest.Mock).mockResolvedValue([]);
  (getLastJobRun as jest.Mock).mockImplementation(async (id: string) =>
    id === "order_mark_abandoned"
      ? {
          status: "Success",
          // Recent, because this fixture is about joining the two spellings of one
          // job's id, not about staleness: an old run here would make the row read
          // Overdue and the subject of the case would be a different row.
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          durationMs: 1200,
        }
      : null
  );
});

const rows = async () => {
  const res = makeRes();
  await getAllCronJobs({ query: {} } as any, res);
  return res.json.mock.calls[0][0].data.jobs;
};

// Register 1687: the count a run reports about its own work has to reach the page, and
// the status read is where it already was - getLastJobRun returns the run, details and
// all. It was dropped here, so the badge could only ever say the word.
it("passes the last run's own details through to the row, so the badge can count them", async () => {
  (getLastJobRun as jest.Mock).mockImplementation(async (id: string) =>
    id === "order_mark_abandoned"
      ? {
          status: "Success",
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          durationMs: 1200,
          details: { asked: 25, failed: 1 },
        }
      : null
  );

  const jobs = await rows();
  const abandoned = jobs.find((job: any) => job.id === "order_mark_abandoned");
  expect(abandoned.lastDetails).toEqual({ asked: 25, failed: 1 });
  // The word is still the run's own word: the count does not become a status.
  expect(abandoned.status).toBe("Success");

  // A run that reported nothing leaves the field off rather than sending an empty
  // object, so the page shows the word alone instead of a badge that counts nothing.
  const caseSweep = jobs.find((job: any) => job.id === "case_sweep");
  expect(caseSweep.lastDetails).toBeUndefined();
});

it("lists each job once, not once per id spelling", async () => {
  const jobs = await rows();
  expect(jobs).toHaveLength(3);
  // Sorted by name, which is the page's default.
  expect(jobs.map((job: any) => job.name)).toEqual([
    "Abandoned Cart Daily Reminders",
    "Abandoned Order Sweep",
    "Case Sweep",
  ]);
});

it("joins the registered name and the recorded runs into one described row", async () => {
  const jobs = await rows();
  const sweep = jobs.find((job: any) => job.name === "Abandoned Order Sweep");

  // The schedule and the service come from the registry, the name and the
  // description from the display table, and the run from the recorded id.
  expect(sweep.schedule).toBe("*/15 * * * *");
  expect(sweep.service).toBe("order-service");
  expect(sweep.description).toContain("Marks unpaid orders abandoned");
  expect(sweep.registered).toBe(true);
  expect(sweep.isActive).toBe(true);
  expect(sweep.status).toBe("Success");
  expect(sweep.lastRun).toBeInstanceOf(Date);
  // The row keeps the id its runs are recorded under, so the history endpoints
  // behind the page still find them.
  expect(sweep.id).toBe("order_mark_abandoned");
});

it("joins the cart job whose two ids differ by more than the separator", async () => {
  const jobs = await rows();
  const cart = jobs.find((job: any) => job.name === "Abandoned Cart Daily Reminders");
  expect(cart.schedule).toBe("0 10 * * *");
  expect(cart.id).toBe("abandoned_cart_daily_reminder");
});

it("resolves a job by either spelling of its id", async () => {
  const res = makeRes();
  await getCronJobDetails({ params: { jobId: "order-mark-abandoned" } } as any, res);
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json.mock.calls[0][0].data.job.id).toBe("order_mark_abandoned");
});

// The detail endpoint read the history under the raw path param while resolving the row under
// either spelling: a deep link under the registry's name found the job and then an empty key, so a
// last-run value sat above a history that was never read. These drive the controller.
describe("the cron detail's unknown id", () => {
  it("answers 404 with the handler's own sentence, and reads no history", async () => {
    // The row's matrix names six states and this is the one nothing drove. The message is asserted
    // with the status because 404 alone passes if the handler starts answering 404 for the wrong
    // reason - an unreadable registry, say - which would be a case that cannot fail.
    (getJobRegistry as jest.Mock).mockResolvedValue([{ id: "order_mark_abandoned", name: "Order mark abandoned" }]);
    (getRecordedJobIds as jest.Mock).mockResolvedValue([]);
    const res = makeRes();

    await getCronJobDetails(detailsRequest("no-such-job"), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: false, message: "Cron job not found" });
    expect(readJobHistory).not.toHaveBeenCalled();
  });
});

describe("the cron detail reads history under the row's own id", () => {
  it("asks for the history under the id the row carries, not the path spelling", async () => {
    (getJobRegistry as jest.Mock).mockResolvedValue([{ id: "order_mark_abandoned", name: "Order mark abandoned" }]);
    (getRecordedJobIds as jest.Mock).mockResolvedValue([]);
    (readJobHistory as jest.Mock).mockResolvedValue({ runs: [], readFailed: false });
    const res = makeRes();

    await getCronJobDetails(detailsRequest("order-mark-abandoned"), res);

    expect(readJobHistory).toHaveBeenCalledWith("order_mark_abandoned");
  });

  it("says the history could not be read rather than reporting a job that never ran", async () => {
    (getJobRegistry as jest.Mock).mockResolvedValue([{ id: "order_mark_abandoned", name: "Order mark abandoned" }]);
    (getRecordedJobIds as jest.Mock).mockResolvedValue([]);
    (readJobHistory as jest.Mock).mockResolvedValue({ runs: [], readFailed: true });
    const res = makeRes();

    await getCronJobDetails(detailsRequest("order-mark-abandoned"), res);

    expect(res.json.mock.calls[0][0].data.historyReadError).toBe(true);
    expect(res.json.mock.calls[0][0].data.executionHistory).toEqual([]);
  });

  it("leaves the figures null when there are no runs to average", async () => {
    (getJobRegistry as jest.Mock).mockResolvedValue([{ id: "order_mark_abandoned", name: "Order mark abandoned" }]);
    (getRecordedJobIds as jest.Mock).mockResolvedValue([]);
    (readJobHistory as jest.Mock).mockResolvedValue({ runs: [], readFailed: false });
    const res = makeRes();

    await getCronJobDetails(detailsRequest("order_mark_abandoned"), res);

    const performance = res.json.mock.calls[0][0].data.performance;
    expect(performance.averageDuration).toBeNull();
    expect(performance.successRate).toBeNull();
    expect(performance.totalExecutions).toBe(0);
  });
});
