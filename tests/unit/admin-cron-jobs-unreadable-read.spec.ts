// Row 2104: a Redis outage on the admin cron page rendered as Pending / Never.
//
// `getLastJobRun` answered `null` for a key that was absent and for a read that threw, so the
// controller's `getJobStatus` turned an outage into Pending, and the page printed "Never" beside
// it - the page answering "has not run yet" when it meant "could not read". One level up the same
// collapse: `getJobRegistry` and `getRecordedJobIds` both caught into `[]`, so a full outage
// rendered "No cron jobs found" over a fleet that was running.
//
// These drive the real controller with the library mocked, one row per state the row's matrix
// names, and assert the word each state produces. The point of the matrix is that the states are
// told apart: a case that only checked "an outage is not Pending" would pass with every state
// collapsed into Unreadable instead.
jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  getJobRegistry: jest.fn(),
  getRecordedJobIds: jest.fn(),
  getLastJobRun: jest.fn(),
  readCronJobSources: jest.fn(),
  getLastRunOfSchedule: jest.fn(),
  getJobHistory: jest.fn().mockResolvedValue([]),
  readJobHistory: jest.fn().mockResolvedValue({ runs: [], readFailed: false }),
  getJobRecordFailures: jest.fn().mockResolvedValue({ rows: [], readError: null }),
  jobRunOverdue: (input: any) => jest.requireActual("@packages/libs/job-runs").jobRunOverdue(input),
  getJobStartedAt: jest.fn(async () => null),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
  canonicalJobId: (id: string) => jest.requireActual("@packages/libs/job-runs").canonicalJobId(id),
}));
jest.mock("@packages/middleware/params", () => ({
  __esModule: true,
  pathParam: (req: any, key: string) => req?.params?.[key],
}));

import { readCronJobSources, getLastRunOfSchedule, getJobStartedAt } from "@packages/libs/job-runs";
import { getAllCronJobs, getCronJobsStats } from "../../apps/admin-service/src/controllers/cron-jobs";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const request = (query: Record<string, string> = {}) => ({ query, user: { id: "admin-1" } } as any);

const entry = (id: string, expression = "*/5 * * * *") => ({
  service: "order-service",
  id,
  expression,
  label: null,
});

const run = (startedAt: string, status: "Success" | "Failed" = "Success") => ({
  jobId: "case_sweep",
  status,
  startedAt,
  durationMs: 12,
});

/** One job in the registry, its runs read however the case says. */
const sources = (id: string, recorded: string[] = []) => ({
  registry: [entry(id)],
  recorded,
  readError: null as string | null,
});

const rowsFrom = async (query: Record<string, string> = {}) => {
  const res = makeRes();
  await getAllCronJobs(request(query), res);
  return res.json.mock.calls[0][0].data;
};

describe("a job whose last run could not be read", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getJobStartedAt as jest.Mock).mockResolvedValue(null);
  });

  it("reads Success when a run is there", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep"));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({
      state: "ran",
      jobId: "case_sweep",
      run: run(new Date(Date.now() - 60_000).toISOString()),
    });

    const data = await rowsFrom();
    expect(data.jobs[0].status).toBe("Success");
    expect(data.jobs[0].readError).toBeUndefined();
    expect(data.readError).toBeNull();
  });

  it("reads Pending and Never only where both are true: no key and no record of a run", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep"));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({ state: "never_ran", jobId: "case_sweep" });

    const data = await rowsFrom();
    expect(data.jobs[0].status).toBe("Pending");
    expect(data.jobs[0].lastRun).toBeNull();
    expect(data.readError).toBeNull();
  });

  it("reads Unreadable, not Pending, when the last-run key throws", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep"));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({
      state: "unreadable",
      jobId: "case_sweep",
      error: "Connection is closed.",
    });

    const data = await rowsFrom();
    expect(data.jobs[0].status).toBe("Unreadable");
    expect(data.jobs[0].lastRun).toBeNull();
    expect(data.jobs[0].readError).toBe("Connection is closed.");
    // The list itself was readable, so the page must not claim the fleet was not.
    expect(data.readError).toBeNull();
  });

  it("keeps the run when one spelling throws and the other holds one", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(
      sources("case_sweep", ["case_sweep", "case-sweep"]),
    );
    (getLastRunOfSchedule as jest.Mock).mockImplementation(async (id: string) =>
      id === "case_sweep"
        ? { state: "unreadable", jobId: id, error: "Connection is closed." }
        : { state: "ran", jobId: id, run: run(new Date(Date.now() - 60_000).toISOString()) },
    );

    const data = await rowsFrom();
    // A run in either spelling is a fact about this job and outranks a read that failed on the
    // other, which is the whole reason the two spellings are read together.
    expect(data.jobs[0].status).toBe("Success");
  });

  it("reads Unreadable when every spelling of the job throws", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(
      sources("case_sweep", ["case_sweep", "case-sweep"]),
    );
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({
      state: "unreadable",
      jobId: "case_sweep",
      error: "Connection is closed.",
    });

    const data = await rowsFrom();
    expect(data.jobs[0].status).toBe("Unreadable");
  });

  it("still lists the jobs when the recorded-run index throws, and says the list is incomplete", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [entry("case_sweep")],
      recorded: [],
      readError: "the recorded-run index could not be read (Connection is closed.)",
    });
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({ state: "never_ran", jobId: "case_sweep" });

    const data = await rowsFrom();
    expect(data.jobs.map((job: any) => job.id)).toEqual(["case_sweep"]);
    expect(data.readError).toBe("the recorded-run index could not be read (Connection is closed.)");
  });

  it("still lists the jobs when the registry throws, and says the list is incomplete", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [],
      recorded: ["case_sweep"],
      readError: "the job registry could not be read (Connection is closed.)",
    });
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({
      state: "ran",
      jobId: "case_sweep",
      run: run("2026-12-29T10:00:00.000Z"),
    });

    const data = await rowsFrom();
    expect(data.jobs.map((job: any) => job.id)).toEqual(["case_sweep"]);
    expect(data.readError).toBe("the job registry could not be read (Connection is closed.)");
  });

  it("answers an empty list with the read's own failure when both lists throw", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [],
      recorded: [],
      readError:
        "the job registry could not be read (Connection is closed.); the recorded-run index could not be read (Connection is closed.)",
    });

    const data = await rowsFrom();
    // The page's empty table reads this instead of "No cron jobs found" - an empty list with a
    // readError is not an empty fleet, and this is the field that says so.
    expect(data.jobs).toEqual([]);
    expect(data.readError).toContain("could not be read");
  });

  it("reads Missing, not Pending and not Unreadable, for an id that recorded a run whose key is gone", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep", ["case_sweep"]));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({ state: "record_missing", jobId: "case_sweep" });

    const data = await rowsFrom();
    // This case was written to keep the lost-record state out of Unreadable, and that part still
    // holds: nothing failed to be read, the record is gone. It said Pending because that was the
    // only other word the page had, and Pending says the job has not started, which this state
    // proves false. Missing is its own word, so the pin keeps its point and loses its compromise.
    expect(data.jobs[0].status).toBe("Missing");
    expect(data.jobs[0].status).not.toBe("Unreadable");
    expect(data.jobs[0].status).not.toBe("Pending");
    expect(data.jobs[0].readError).toBeUndefined();
  });

  it("counts a lost record as Missing in the stats, apart from Pending", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep", ["case_sweep"]));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({ state: "record_missing", jobId: "case_sweep" });

    const res = makeRes();
    await getCronJobsStats(request(), res);
    const stats = res.json.mock.calls[0][0].data;

    expect(stats.missing).toBe(1);
    expect(stats.pending).toBe(0);
  });

  it("reads Running when the in-flight mark is newer than the last run", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep"));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({
      state: "ran",
      jobId: "case_sweep",
      run: run("2026-12-29T10:00:00.000Z"),
    });
    (getJobStartedAt as jest.Mock).mockResolvedValue(new Date("2026-12-29T10:04:00.000Z"));

    const data = await rowsFrom();
    expect(data.jobs[0].status).toBe("Running");
    expect(data.jobs[0].runningSince).toBe("2026-12-29T10:04:00.000Z");
  });

  it("reads Overdue when the last run is older than the job's own gap", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep", [], ));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({
      state: "ran",
      jobId: "case_sweep",
      run: run("2026-12-29T06:00:00.000Z"),
    });

    const data = await rowsFrom();
    expect(data.jobs[0].status).toBe("Overdue");
    expect(data.jobs[0].overdue).toBe(true);
  });

  it("counts unreadable rows apart from Pending, so the cards do not add the outage back", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep"));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({
      state: "unreadable",
      jobId: "case_sweep",
      error: "Connection is closed.",
    });

    const data = await rowsFrom();
    expect(data.stats.unreadable).toBe(1);
    expect(data.stats.pending).toBe(0);
  });

  it("sorts an unreadable row last by last run, so it does not read as the most neglected job", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [entry("a_readable"), entry("b_unreadable")],
      recorded: [],
      readError: null,
    });
    (getLastRunOfSchedule as jest.Mock).mockImplementation(async (id: string) =>
      id === "b_unreadable"
        ? { state: "unreadable", jobId: id, error: "Connection is closed." }
        : { state: "ran", jobId: id, run: run("2026-12-29T10:00:00.000Z") },
    );

    const ascending = await rowsFrom({ sortBy: "lastRun", sortOrder: "asc" });
    const descending = await rowsFrom({ sortBy: "lastRun", sortOrder: "desc" });
    // Last in both directions: an unreadable row has no place on a timeline of last runs, and the
    // 0 a null used to become put it at the top of "oldest first", where it read as neglect.
    expect(ascending.jobs.map((job: any) => job.id)).toEqual(["a_readable", "b_unreadable"]);
    expect(descending.jobs.map((job: any) => job.id)).toEqual(["a_readable", "b_unreadable"]);
  });
});

// Row 01MB1VT9X3: the cards counted a list that could not be read and printed 0 for it.
describe("the stats the cards are counted from", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getJobStartedAt as jest.Mock).mockResolvedValue(null);
  });

  it("carries the list's read failure into the stats payload", async () => {
    // The cards count rows; a list that could not be read in full cannot produce a count, and a
    // zero there is the false all-clear the table already refuses to print.
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [],
      recorded: [],
      readError: "the job registry could not be read (Connection is closed.)",
    });

    const res = makeRes();
    await getCronJobsStats(request(), res);
    const stats = res.json.mock.calls[0][0].data;

    expect(stats.readError).toContain("Connection is closed.");
    expect(stats.total).toBe(0);
  });

  it("answers no failure when the list was read", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue(sources("case_sweep"));
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({ state: "never_ran", jobId: "case_sweep" });

    const res = makeRes();
    await getCronJobsStats(request(), res);
    const stats = res.json.mock.calls[0][0].data;

    expect(stats.readError).toBeNull();
    expect(stats.total).toBe(1);
  });
});
