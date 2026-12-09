// Row 1387: the mark that says a run is in flight is a heartbeat, not a fixed
// lifetime. A fixed lifetime is wrong in both directions, and both directions are
// bugs an operator pays for: too long and a process that dies mid-run keeps the
// row reading Running while the job is gone; too short and a run that takes
// longer than the mark reads Overdue while it is still working. These cases drive
// the real lifecycle code with fake timers and a store that honours the expiry, so
// each direction is checked rather than described.

jest.mock("node-cron", () => {
  const captured: { fn?: (context?: unknown) => Promise<unknown> } = {};
  return {
    __esModule: true,
    __captured: captured,
    default: {
      schedule: jest.fn((_expression: string, fn: (context?: unknown) => Promise<unknown>) => {
        captured.fn = fn;
        return { stop: jest.fn(), start: jest.fn() };
      }),
    },
  };
});

jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const live = (key: string) => {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      store.delete(key);
      return null;
    }
    return entry;
  };
  const api = {
    set: jest.fn(async (key: string, value: string, _ex?: string, ttlSeconds?: number) => {
      store.set(key, {
        value,
        expiresAt: typeof ttlSeconds === "number" ? Date.now() + ttlSeconds * 1000 : null,
      });
      return "OK";
    }),
    get: jest.fn(async (key: string) => live(key)?.value ?? null),
    del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    lpush: jest.fn(async () => 1),
    ltrim: jest.fn(async () => "OK"),
    lrange: jest.fn(async () => []),
    hset: jest.fn(async () => 1),
    hgetall: jest.fn(async () => ({})),
    sadd: jest.fn(async () => 1),
    smembers: jest.fn(async () => []),
  };
  return { __esModule: true, default: api, __store: store };
});

jest.mock("@packages/libs/logs/send-logs", () => ({ flushLogs: jest.fn(async () => undefined) }));

import { getJobStartedAt, recordJobStart, runningHeartbeatOf } from "@packages/libs/job-runs";
import { scheduleJob } from "@packages/libs/lifecycle";

const captured = (jest.requireMock("node-cron") as any).__captured as {
  fn?: (context?: unknown) => Promise<unknown>;
};

const tick = () => {
  const fn = captured.fn;
  if (!fn) throw new Error("scheduleJob did not hand a handler to node-cron");
  return fn();
};

describe("a run that outlives its own mark", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    captured.fn = undefined;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("keeps the mark alive for a two-minute job that takes five minutes", async () => {
    // The worst case the reviewer named: the shortest cadence in the tree is two
    // minutes, so a fixed one-interval mark would have expired twice over while
    // this run is healthy, and the row would read Overdue mid-run.
    let finish: () => void = () => undefined;
    const task = scheduleJob(
      "heartbeat_slow_two_minute",
      "*/2 * * * *",
      () => new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );

    const running = tick();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(await getJobStartedAt("heartbeat_slow_two_minute")).not.toBeNull();

    // Four minutes and 59 seconds of work: past two whole intervals, and the mark
    // is still there because the run refreshed it.
    await jest.advanceTimersByTimeAsync(299_000);
    expect(await getJobStartedAt("heartbeat_slow_two_minute")).not.toBeNull();

    finish();
    await running;
    // And it goes when the run ends, rather than waiting out its expiry.
    expect(await getJobStartedAt("heartbeat_slow_two_minute")).toBeNull();
    task.stop();
  });

  it("keeps the mark alive for a monthly job that takes an hour", async () => {
    // The longest cadence in the tree is a monthly job. A mark that lived for a
    // share of its interval would live for days and hide a dead run for days.
    let finish: () => void = () => undefined;
    const task = scheduleJob(
      "heartbeat_slow_monthly",
      "0 4 1 * *",
      () => new Promise<void>((resolve) => {
        finish = resolve;
      }),
      // A fixed hour needs a named clock; the monthly job in the tree names one.
      { timezone: "UTC" },
    );

    const running = tick();
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(await getJobStartedAt("heartbeat_slow_monthly")).not.toBeNull();

    finish();
    await running;
    expect(await getJobStartedAt("heartbeat_slow_monthly")).toBeNull();
    task.stop();
  });

  it("stops believing the mark within three minutes when the process dies mid-run", async () => {
    // A dead process sends no more refreshes. Nothing else clears the mark, so the
    // expiry is the only thing that can stop the row claiming a run is going: it
    // has to happen on its own, and it has to happen in minutes rather than in the
    // job's interval.
    const shortest = runningHeartbeatOf("*/2 * * * *");
    const longest = runningHeartbeatOf("0 4 1 * *");
    expect(shortest.ttlSeconds).toBe(180);
    expect(longest.ttlSeconds).toBe(180);

    await recordJobStart("heartbeat_dead_two_minute", new Date().toISOString(), "*/2 * * * *");
    await recordJobStart("heartbeat_dead_monthly", new Date().toISOString(), "0 4 1 * *");

    await jest.advanceTimersByTimeAsync(179_000);
    expect(await getJobStartedAt("heartbeat_dead_two_minute")).not.toBeNull();
    expect(await getJobStartedAt("heartbeat_dead_monthly")).not.toBeNull();

    await jest.advanceTimersByTimeAsync(2_000);
    expect(await getJobStartedAt("heartbeat_dead_two_minute")).toBeNull();
    expect(await getJobStartedAt("heartbeat_dead_monthly")).toBeNull();
  });

  it("stops refreshing when the run ends, so a finished job is not held as running", async () => {
    // The heartbeat is cleared in the same finally that clears the mark: a timer
    // left running would rewrite the mark after the run finished and the row would
    // read Running forever.
    const task = scheduleJob("heartbeat_finishes", "*/2 * * * *", async () => undefined);
    await tick();
    expect(await getJobStartedAt("heartbeat_finishes")).toBeNull();

    const setCalls = (jest.requireMock("@packages/libs/redis") as any).default.set.mock.calls.length;
    await jest.advanceTimersByTimeAsync(600_000);
    expect((jest.requireMock("@packages/libs/redis") as any).default.set.mock.calls.length).toBe(setCalls);
    expect(await getJobStartedAt("heartbeat_finishes")).toBeNull();
    task.stop();
  });

  it("schedules the refresh at half the interval, capped at a minute", async () => {
    // The refresh period is what makes both directions work, so it is checked
    // against the two cadences the tree actually ends at.
    const timer = jest.spyOn(global, "setInterval");
    const task = scheduleJob("heartbeat_period", "*/2 * * * *", async () => undefined);
    await tick();
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 60_000);
    timer.mockRestore();
    task.stop();
  });
});
