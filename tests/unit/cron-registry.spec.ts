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
  };
  return { __esModule: true, default: api, __store: store };
});

import {
  getJobRegistry,
  getRecordedJobIds,
  publishJobRegistry,
  recordJobRun,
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
      { name: "reconciliation_sweep", expression: "0 * * * *" },
      { name: "order_card_delivery", expression: "37 * * * *" },
    ]);

    expect(await getJobRegistry()).toEqual([
      { service: "order-service", id: "reconciliation_sweep", expression: "0 * * * *" },
      { service: "order-service", id: "order_card_delivery", expression: "37 * * * *" },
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
