import { readFileSync } from "fs";
import { join } from "path";
// Row 392: the cron dashboard lists jobs from the registry the services publish
// at boot, not from a list kept in the admin source. These cases pin the three
// things that make that safe: the registry round-trips, an id that has run but is
// no longer registered stays visible, and a registered job with no run record
// says so instead of disappearing.

jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, any>();
  const api = {
    set: jest.fn(async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    }),
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    lpush: jest.fn(async (k: string, v: string) => {
      const list = store.get(k) ?? [];
      list.unshift(v);
      store.set(k, list);
      return list.length;
    }),
    ltrim: jest.fn(async () => "OK"),
    lrange: jest.fn(async (k: string, start: number, end: number) =>
      (store.get(k) ?? []).slice(start, end + 1),
    ),
    hset: jest.fn(async (k: string, field: string, value: string) => {
      const hash = store.get(k) ?? new Map<string, string>();
      hash.set(field, value);
      store.set(k, hash);
      return 1;
    }),
    hgetall: jest.fn(async (k: string) => Object.fromEntries(store.get(k) ?? new Map())),
    sadd: jest.fn(async (k: string, member: string) => {
      const set = store.get(k) ?? new Set<string>();
      set.add(member);
      store.set(k, set);
      return 1;
    }),
    smembers: jest.fn(async (k: string) => [...(store.get(k) ?? new Set<string>())]),
    // `getLastRunOfSchedule` asks whether an id ever recorded a run before it answers
    // `never_ran`; without this the throw is caught and the row reads Unreadable, which is
    // the right answer to a broken read and the wrong one to an unmodelled double.
    sismember: jest.fn(async (k: string, member: string) =>
      (store.get(k) ?? new Set<string>()).has(member) ? 1 : 0,
    ),
    del: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
  };
  return { __esModule: true, default: api, __store: store };
});

import {
  clearJobStart,
  getJobRegistry,
  getJobStartedAt,
  getRecordedJobIds,
  publishJobRegistry,
  recordJobRun,
  recordJobStart,
  refreshJobStart,
} from "@packages/libs/job-runs";
import { getAllCronJobs, getCronJobsStats } from "../../apps/admin-service/src/controllers/cron-jobs";
import { registeredJobSpecs, scheduleJob } from "@packages/libs/lifecycle";

const redis = require("@packages/libs/redis");
const store: Map<string, any> = redis.__store;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const list = async (query: Record<string, unknown> = {}) => {
  const res = makeRes();
  await getAllCronJobs({ query } as any, res);
  return res.json.mock.calls[0][0].data;
};

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
});

describe("the published job registry", () => {
  it("round-trips what a service registered", async () => {
    await publishJobRegistry("order-service", [
      { name: "reconciliation_sweep", expression: "0 * * * *", label: "Hourly" },
      { name: "order_card_delivery", expression: "37 * * * *" },
    ]);

    // The label is the sentence scheduleJob derived from the expression, and it travels with
    // the entry so the dashboard prints the registration's own words rather than a table's
    // (row 1457). An entry published without one reads as null, which is what the page falls
    // back to the expression for.
    expect(await getJobRegistry()).toEqual([
      { service: "order-service", id: "reconciliation_sweep", expression: "0 * * * *", label: "Hourly" },
      { service: "order-service", id: "order_card_delivery", expression: "37 * * * *", label: null },
    ]);
  });

  it("keeps the services separate and survives a field it cannot parse", async () => {
    await publishJobRegistry("order-service", [{ name: "case_sweep", expression: "*/15 * * * *" }]);
    await publishJobRegistry("seller-service", [{ name: "shop_deletion_processing", expression: "0 * * * *" }]);
    await redis.default.hset("cron:registry", "broken-service", "not json");

    const entries = await getJobRegistry();
    expect(entries.map((entry) => entry.service).sort()).toEqual(["order-service", "seller-service"]);
  });

  it("records which ids have ever run, so a job that stops being registered can still be listed", async () => {
    await recordJobRun("reconciliation_sweep", {
      status: "Success",
      startedAt: "2026-12-06T10:00:00.000Z",
      durationMs: 1200,
    });

    expect(await getRecordedJobIds()).toEqual(["reconciliation_sweep"]);
  });
});

describe("what a service publishes", () => {
  it("exposes the schedule each job was registered with", () => {
    // The registry entry comes from the same call that registered the cron, so it
    // cannot claim a schedule the job does not run on.
    const task = scheduleJob("probe-job", "*/5 * * * *", async () => undefined);
    try {
      expect(registeredJobSpecs()).toContainEqual({
        name: "probe-job",
        expression: "*/5 * * * *",
        label: "Every 5 minutes",
      });
    } finally {
      task.stop();
    }
  });
});

describe("the cron dashboard list", () => {
  it("lists a registered job that has never run, as Pending rather than absent", async () => {
    await publishJobRegistry("order-service", [
      { name: "reconciliation_sweep", expression: "0 * * * *" },
    ]);

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "reconciliation_sweep");

    expect(job).toBeDefined();
    expect(job.schedule).toBe("0 * * * *");
    expect(job.service).toBe("order-service");
    expect(job.status).toBe("Pending");
    expect(job.lastRun).toBeNull();
    expect(job.registered).toBe(true);
  });

  it("keeps a job that has run but is no longer published, and says so", async () => {
    await recordJobRun("retired_job", {
      status: "Success",
      startedAt: "2026-12-06T09:00:00.000Z",
      durationMs: 500,
    });

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "retired_job");

    expect(job).toBeDefined();
    expect(job.service).toBe("not currently registered");
    expect(job.registered).toBe(false);
    expect(job.isActive).toBe(false);
    expect(job.lastRun).not.toBeNull();
  });

  it("never hides an id it has no display text for", async () => {
    await publishJobRegistry("order-service", [
      { name: "some_new_sweep", expression: "5 * * * *" },
    ]);

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "some_new_sweep");

    expect(job.name).toBe("some_new_sweep");
    expect(job.category).toBe("Undescribed");
  });

  it("counts only published jobs as active, so an unregistered one cannot look live", async () => {
    await publishJobRegistry("order-service", [
      { name: "case_sweep", expression: "*/15 * * * *" },
    ]);
    await recordJobRun("retired_job", {
      status: "Failed",
      startedAt: "2026-12-06T09:00:00.000Z",
      durationMs: 500,
    });

    const res = makeRes();
    await getCronJobsStats({} as any, res);
    const stats = res.json.mock.calls[0][0].data;

    expect(stats.total).toBe(2);
    expect(stats.active).toBe(1);
    expect(stats.inactive).toBe(1);
    expect(stats.failed).toBe(1);
    expect(stats.categories).toEqual({ Support: 1, Undescribed: 1 });
  });

  it("finds a job by id even when it is no longer registered", async () => {
    await recordJobRun("retired_job", {
      status: "Success",
      startedAt: "2026-12-06T09:00:00.000Z",
      durationMs: 500,
    });

    const { jobs } = await list({ search: "retired_job" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].registered).toBe(false);
  });
});

describe("a job that stopped running is not the same row as a job that never started", () => {
  // Row 1387: every sweep records its run and the page shows the last one, but
  // nothing compared that record to the job's own cadence - so a stopped job and
  // a job that had not started both read Pending, which is the word this closes.
  const MINUTE = 60_000;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  it("says Overdue for a registered job whose last run is past its own gap", async () => {
    await publishJobRegistry("order-service", [
      { name: "case_sweep", expression: "*/15 * * * *" },
    ]);
    await recordJobRun("case_sweep", { status: "Success", startedAt: ago(3 * 60 * MINUTE), durationMs: 900 });

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "case_sweep");

    expect(job.status).toBe("Overdue");
    expect(job.overdue).toBe(true);
    expect(job.intervalMs).toBe(15 * MINUTE);
    expect(job.overdueByMs).toBeGreaterThan(0);
    // The run's own outcome is kept: a job that failed and then stopped is still
    // a failed run, and the count of failed jobs must not drop to zero.
    expect(job.lastStatus).toBe("Success");
  });

  it("says Pending, not Overdue, for a registered job that has never run", async () => {
    await publishJobRegistry("order-service", [
      { name: "case_sweep", expression: "*/15 * * * *" },
    ]);

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "case_sweep");

    expect(job.status).toBe("Pending");
    expect(job.overdue).toBe(false);
    expect(job.overdueByMs).toBeNull();
    expect(job.intervalMs).toBe(15 * MINUTE);
  });

  it("leaves a job inside its gap alone", async () => {
    await publishJobRegistry("order-service", [
      { name: "case_sweep", expression: "*/15 * * * *" },
    ]);
    await recordJobRun("case_sweep", { status: "Success", startedAt: ago(5 * MINUTE), durationMs: 900 });

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "case_sweep");

    expect(job.status).toBe("Success");
    expect(job.overdue).toBe(false);
  });

  it("counts a row by the word it shows, so the numbers add up to the page", async () => {
    await publishJobRegistry("order-service", [
      { name: "case_sweep", expression: "*/15 * * * *" },
      { name: "help_notify_sweep", expression: "*/10 * * * *" },
    ]);
    await recordJobRun("case_sweep", { status: "Failed", startedAt: ago(3 * 60 * MINUTE), durationMs: 900 });
    await recordJobRun("help_notify_sweep", { status: "Success", startedAt: ago(2 * MINUTE), durationMs: 900 });

    const all = await list();
    // The row reads Overdue, so it is counted as Overdue and not as Failed: a
    // Failed count of 1 over a page whose only failure badge says Overdue is a
    // number the operator cannot find on the screen.
    expect(all.stats.overdue).toBe(1);
    expect(all.stats.failed).toBe(0);
    // What the run did is still in the row, which is where the screen writes it.
    const stopped = all.jobs.find((job: any) => job.id === "case_sweep");
    expect(stopped.lastStatus).toBe("Failed");

    const overdueOnly = await list({ status: "overdue" });
    expect(overdueOnly.jobs.map((job: any) => job.id)).toEqual(["case_sweep"]);

    // And the filter agrees with the count: the word the row shows is the only
    // thing it matches, so nothing reading Overdue comes back under failed.
    const failedOnly = await list({ status: "failed" });
    expect(failedOnly.jobs).toEqual([]);
  });

  it("reads Running, not Overdue, while a slow run is still in flight", async () => {
    // The reviewer's case, and the one that matters: recordJobRun is written when a
    // run finishes, so a fifteen-minute job measured from its last completed run
    // passes the ten-minute slack while it is working. A badge that cries wolf on a
    // healthy run is the badge that gets ignored.
    await publishJobRegistry("order-service", [
      { name: "case_sweep", expression: "*/15 * * * *" },
    ]);
    await recordJobRun("case_sweep", { status: "Success", startedAt: ago(40 * MINUTE), durationMs: 900 });
    await recordJobStart("case_sweep", ago(3 * MINUTE));

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "case_sweep");

    expect(job.status).toBe("Running");
    expect(job.overdue).toBe(false);
    expect(job.overdueByMs).toBeNull();
    expect(job.runningSince).not.toBeNull();
    // The last completed run is still reported, so the row can say what it did.
    expect(job.lastStatus).toBe("Success");
  });

  it("ignores a mark older than the last completed run, so a dead process cannot hide a stop", async () => {
    await publishJobRegistry("order-service", [
      { name: "case_sweep", expression: "*/15 * * * *" },
    ]);
    await recordJobRun("case_sweep", { status: "Success", startedAt: ago(10 * MINUTE), durationMs: 900 });
    await recordJobStart("case_sweep", ago(60 * MINUTE));

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "case_sweep");

    expect(job.status).toBe("Success");
    expect(job.overdue).toBe(false);
    expect(job.runningSince).toBeNull();
  });

  it("does not call an unregistered job overdue, because it has no cadence to be late against", async () => {
    await recordJobRun("retired_job", { status: "Success", startedAt: ago(30 * 24 * 60 * MINUTE), durationMs: 500 });

    const { jobs } = await list();
    const job = jobs.find((entry: any) => entry.id === "retired_job");

    expect(job.registered).toBe(false);
    expect(job.overdue).toBe(false);
    expect(job.status).toBe("Success");
  });

  it("clears only the mark its own run wrote", async () => {
    // Two replicas can run the same job. The one that finishes first must not
    // delete the mark the other is still working under, or the row would read a
    // stopped job while it is running.
    await recordJobStart("case_sweep", "2026-12-09T10:00:00.000Z");
    await clearJobStart("case_sweep", "2026-12-09T09:00:00.000Z");
    expect(await getJobStartedAt("case_sweep")).not.toBeNull();

    await clearJobStart("case_sweep", "2026-12-09T10:00:00.000Z");
    expect(await getJobStartedAt("case_sweep")).toBeNull();
  });

  it("refreshes only the mark its own run wrote", async () => {
    // Two replicas, one job: the older run's heartbeat must not keep a newer run's
    // mark alive, and a refresh must not resurrect a mark that has already cleared.
    await recordJobStart("case_sweep", "2026-12-09T10:00:00.000Z", "*/15 * * * *");
    await refreshJobStart("case_sweep", "2026-12-09T09:00:00.000Z", "*/15 * * * *");
    expect((await getJobStartedAt("case_sweep"))?.toISOString()).toBe("2026-12-09T10:00:00.000Z");

    await clearJobStart("case_sweep", "2026-12-09T10:00:00.000Z");
    await refreshJobStart("case_sweep", "2026-12-09T10:00:00.000Z", "*/15 * * * *");
    expect(await getJobStartedAt("case_sweep")).toBeNull();
  });

  it("renders the word the server sends, so a badge cannot fall back to grey", () => {
    const source = readFileSync(
      join(__dirname, "../../apps/admin-ui/src/app/dashboard/cron-jobs/page.tsx"),
      "utf8",
    );
    expect(source).toContain("Overdue: {");
    expect(source).toContain('<option value="overdue">Overdue</option>');
  });
});
