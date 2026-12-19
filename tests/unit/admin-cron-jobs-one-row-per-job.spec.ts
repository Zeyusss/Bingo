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
  getLastJobRun: jest.fn(),
  getJobHistory: jest.fn().mockResolvedValue([]),
  getJobRecordFailures: jest.fn().mockResolvedValue([]),
  // The real one, not a stub: the row's status word now depends on it (row 1387),
  // and a stub here would let these cases pass while the page said nothing true
  // about a job that stopped.
  jobRunOverdue: (input: any) =>
    jest.requireActual("@packages/libs/job-runs").jobRunOverdue(input),
  // Nothing is in flight in these cases; they are about joining two spellings of
  // one job's id.
  getJobStartedAt: jest.fn(async () => null),
  // scheduleJob marks a run as in flight (row 290), which the cron dashboard reads,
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
  getJobRecordFailures,
  getJobRegistry,
  getLastJobRun,
  getRecordedJobIds,
} from "@packages/libs/job-runs";
import {
  getAllCronJobs,
  getCronJobDetails,
} from "../../apps/admin-service/src/controllers/cron-jobs";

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
