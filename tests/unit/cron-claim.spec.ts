// The cron claim, and the release that makes a TTL longer than the interval
// safe. The bug these cases exist for: a run whose lease expired mid-flight
// releasing the lease a later run had taken.

import { RELEASE_IF_OURS } from "@packages/libs/cron-lock";

jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, string>();
  const api = {
    set: jest.fn(async (key: string, value: string, _mode?: string, _ttl?: number, nx?: string) => {
      if (nx === "NX" && store.has(key)) return null;
      store.set(key, value);
      return "OK";
    }),
    // Refuse anything that is not the compare-and-delete this module ships, so
    // a mutated script, or a swapped key and token, fails here instead of
    // shipping a release that clears another run's claim. The fake must not be
    // more forgiving than Redis is of the wrong program.
    // The fake reads the program it is handed instead of reimplementing the one
    // we meant to write: a script that compares the token deletes only on a
    // match, a bare delete deletes anyway, and anything else is refused. So a
    // mutated script fails the behavioural cases, not just a text assertion.
    eval: jest.fn(async (script: string, keys: number, key: string, token: string) => {
      if (keys !== 1) throw new Error(`expected 1 key, got ${keys}`);
      const comparesToken = /redis\.call\("get", KEYS\[1\]\) == ARGV\[1\]/.test(script);
      const deletesInsideBranch = /then\s+return redis\.call\("del", KEYS\[1\]\)/.test(script);
      const deletesAnyway = /^\s*return redis\.call\("del", KEYS\[1\]\)\s*;?\s*$/.test(script);
      if (comparesToken && deletesInsideBranch) {
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      if (deletesAnyway) {
        store.delete(key);
        return 1;
      }
      throw new Error("eval called with a script this test does not understand");
    }),
    __store: store,
  };
  return { __esModule: true, default: api };
});

const mockSchedule = jest.fn((_expression: string, _handler: unknown, options: Record<string, unknown>) => ({
  stop: jest.fn(),
  options,
}));
jest.mock("node-cron", () => ({ schedule: (...args: any[]) => mockSchedule(args[0], args[1], args[2]) }));

import { claimCronRun, claimLease, withCronClaim } from "@packages/libs/cron-lock";
import { scheduleJob } from "@packages/libs/lifecycle";
import redis from "@packages/libs/redis";

const store = (redis as any).__store as Map<string, string>;


beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
});

describe("the release program", () => {
  it("deletes only inside the branch that found our token", () => {
    expect(RELEASE_IF_OURS).toMatch(/redis\.call\("get", KEYS\[1\]\) == ARGV\[1\]/);
    expect(RELEASE_IF_OURS).toMatch(/then\s+return redis\.call\("del", KEYS\[1\]\)/);
  });

  it("is called with the script, one key, the key and the token", async () => {
    const claim = await claimCronRun("probe", 60_000);
    await claim!.release();
    expect(redis.eval).toHaveBeenCalledWith(RELEASE_IF_OURS, 1, "cron-lock:probe", expect.any(String));
  });
});

describe("the cron claim", () => {
  it("lets one replica in and tells the others to skip", async () => {
    const first = await claimCronRun("probe", 60_000);
    const second = await claimCronRun("probe", 60_000);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    await first!.release();
  });

  it("frees the claim when the run gives it back, so the next tick runs", async () => {
    const first = await claimCronRun("probe", 60_000);
    await first!.release();
    const second = await claimCronRun("probe", 60_000);
    expect(second).not.toBeNull();
    await second!.release();
  });

  it("does not clear a claim another run took after ours expired", async () => {
    const first = await claimCronRun("probe", 60_000);
    // The TTL runs out mid-run and a later tick takes the claim.
    store.delete("cron-lock:probe");
    const second = await claimCronRun("probe", 60_000);
    expect(second).not.toBeNull();

    // The slow run finishing must not release the lease it no longer holds.
    await first!.release();
    expect(store.has("cron-lock:probe")).toBe(true);
    expect(await claimCronRun("probe", 60_000)).toBeNull();
    await second!.release();
  });

  it("runs anyway when Redis cannot take the claim, and releases nothing", async () => {
    (redis.set as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
    const claim = await claimCronRun("probe", 60_000);
    expect(claim).not.toBeNull();
    await claim!.release();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("fails closed for a lease that is not a cron claim", async () => {
    (redis.set as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
    await expect(claimLease("case-decision:abc", 60_000)).rejects.toThrow("redis down");
  });
});

describe("withCronClaim", () => {
  it("gives the claim back when the run throws", async () => {
    await expect(
      withCronClaim("probe", 60_000, async () => {
        throw new Error("job failed");
      }),
    ).rejects.toThrow("job failed");
    expect(store.has("cron-lock:probe")).toBe(false);
  });

  it("reports that it did not run when another replica holds the claim", async () => {
    const held = await claimCronRun("probe", 60_000);
    const ran = jest.fn();
    expect(await withCronClaim("probe", 60_000, ran)).toEqual({ ran: false });
    expect(ran).not.toHaveBeenCalled();
    await held!.release();
  });
});

describe("scheduleJob", () => {
  it("skips a tick that lands while the same job is still running in this process", () => {
    const task = scheduleJob("probe", "*/5 * * * *", async () => undefined) as any;
    expect(task.options.noOverlap).toBe(true);
  });
});
