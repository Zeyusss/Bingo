// A scheduled job is scheduled hyphenated and records underscored, and the two spellings are the same
// job. The lookup resolved the schedule's name forward to the record's name and read only that key, so
// a record written under the schedule's own spelling - by a caller that passed it, or by the code
// before the write side canonicalised - was invisible: no key, no member of the recorded set, and the
// lookup answered never_ran over a record that exists. That is the reassuring answer the four states
// of JobRunLookup were built to remove, one layer further out than the case they were built for.
//
// Both directions are held here: the write canonicalises, and the read still finds a record under
// either spelling. The second half is what makes a record written before this change readable rather
// than merely unreachable.
const mockRedis = {
  sadd: jest.fn(),
  set: jest.fn(),
  lpush: jest.fn(),
  ltrim: jest.fn(),
  get: jest.fn(),
  sismember: jest.fn(),
  lrange: jest.fn(),
  // The history read asks the registry for the spellings a job is published under, because a caller
  // holding the recorded id cannot name the schedule's spelling itself (row 2106).
  hgetall: jest.fn(),
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: mockRedis,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { audit_logs: { create: jest.fn(), findMany: jest.fn() } },
}));

import { getLastRunOfSchedule, readJobHistory, recordJobRun } from "../../packages/libs/job-runs";

const run = { status: "Success" as const, startedAt: "2026-12-28T22:00:00.000Z", durationMs: 12 };

beforeEach(() => {
  jest.clearAllMocks();
  mockRedis.sadd.mockResolvedValue(1);
  mockRedis.set.mockResolvedValue("OK");
  mockRedis.lpush.mockResolvedValue(1);
  mockRedis.ltrim.mockResolvedValue("OK");
  mockRedis.get.mockResolvedValue(null);
  mockRedis.sismember.mockResolvedValue(0);
  mockRedis.lrange.mockResolvedValue([]);
  mockRedis.hgetall.mockResolvedValue({});
});

describe("a job's two names", () => {
  it("records under the canonical id whatever name the caller passed", async () => {
    await recordJobRun("seller-ledger-repair", run);

    expect(mockRedis.set).toHaveBeenCalledWith("cron:last:seller_ledger_repair", JSON.stringify(run));
    expect(mockRedis.sadd).toHaveBeenCalledWith("cron:recorded", "seller_ledger_repair");
    // And not under the name it was handed: two keys for one job is the disagreement this closes.
    expect(mockRedis.set).not.toHaveBeenCalledWith("cron:last:seller-ledger-repair", expect.anything());
    expect(mockRedis.sadd).not.toHaveBeenCalledWith("cron:recorded", "seller-ledger-repair");
  });

  it("finds a record written under the schedule's own spelling instead of answering never_ran", async () => {
    mockRedis.get.mockImplementation(async (key: string) =>
      key === "cron:last:seller-ledger-repair" ? JSON.stringify(run) : null,
    );

    await expect(getLastRunOfSchedule("seller-ledger-repair")).resolves.toEqual({
      state: "ran",
      jobId: "seller_ledger_repair",
      run,
    });
  });

  it("keeps record_missing distinct for a record that was lost under either spelling", async () => {
    mockRedis.sismember.mockImplementation(async (_key: string, member: string) =>
      member === "seller-ledger-repair" ? 1 : 0,
    );

    await expect(getLastRunOfSchedule("seller-ledger-repair")).resolves.toEqual({
      state: "record_missing",
      jobId: "seller_ledger_repair",
    });
  });

  it("still answers never_ran when neither spelling has anything", async () => {
    await expect(getLastRunOfSchedule("seller-ledger-repair")).resolves.toEqual({
      state: "never_ran",
      jobId: "seller_ledger_repair",
    });
  });
});

// The history read had the same shortfall the lookup above was fixed for: one key, built from
// whatever the caller passed, so a caller holding the registry's spelling found the row and read a
// key nothing writes. These are the two halves of the fix - both spellings read, and a failure that
// is not an empty list.
describe("a job's history, under either name", () => {
  it("reads the canonical key and the spelling it was handed, newest first", async () => {
    const older = { status: "Success" as const, startedAt: "2026-12-27T22:00:00.000Z", durationMs: 10 };
    const newer = { status: "Failed" as const, startedAt: "2026-12-28T22:00:00.000Z", durationMs: 30 };
    mockRedis.lrange.mockImplementation(async (key: string) =>
      key === "cron:history:seller_ledger_repair" ? [JSON.stringify(older)] : [JSON.stringify(newer)],
    );

    const read = await readJobHistory("seller-ledger-repair");

    expect(mockRedis.lrange).toHaveBeenCalledWith("cron:history:seller_ledger_repair", 0, expect.any(Number));
    expect(mockRedis.lrange).toHaveBeenCalledWith("cron:history:seller-ledger-repair", 0, expect.any(Number));
    expect(read.readFailed).toBe(false);
    expect(read.runs.map((run) => run.startedAt)).toEqual([newer.startedAt, older.startedAt]);
  });

  it("returns one copy of a run that is under both keys", async () => {
    const run = { status: "Success" as const, startedAt: "2026-12-28T22:00:00.000Z", durationMs: 12 };
    mockRedis.lrange.mockResolvedValue([JSON.stringify(run)]);

    const read = await readJobHistory("seller-ledger-repair");

    expect(read.runs).toHaveLength(1);
  });

  it("reports a failed read instead of an empty history, because those are different facts", async () => {
    mockRedis.lrange.mockRejectedValue(new Error("redis down"));

    const read = await readJobHistory("seller_ledger_repair");

    expect(read).toEqual({ runs: [], readFailed: true });
  });
});

// Row 2106: the history union was only as wide as the spelling the caller held.
//
// `readJobHistory` read the id it was given and that id's canonical form. For a job that is still
// registered, the controller passes the row's recorded id, so the schedule's hyphenated spelling was
// never read - and the canonicaliser only runs one way, so the caller could not have supplied it.
// A run recorded under the schedule's name was invisible, which is the same defect the last-run
// lookup had, one layer out.
//
// The fix resolves the key set from the job rather than from the caller: the id given, its canonical
// form, and every spelling the registry publishes for the same job. These drive the read with a
// registry and a history key in the spelling the caller does not hold.
describe("a job's history under every spelling it has", () => {
  const registry = (names: string[]) => ({
    "order-service": JSON.stringify(names.map((name) => ({ name, expression: "*/5 * * * *" }))),
  });

  it("finds a run recorded under the schedule's spelling when the caller holds the recorded id", async () => {
    mockRedis.hgetall.mockResolvedValue(registry(["seller-ledger-repair"]));
    mockRedis.lrange.mockImplementation(async (key: string) =>
      key === "cron:history:seller-ledger-repair" ? [JSON.stringify(run)] : [],
    );

    const read = await readJobHistory("seller_ledger_repair");
    expect(read.readFailed).toBe(false);
    expect(read.runs).toEqual([run]);
  });

  it("still finds a run recorded under the recorded id when the caller holds the schedule's name", async () => {
    mockRedis.hgetall.mockResolvedValue(registry(["seller-ledger-repair"]));
    mockRedis.lrange.mockImplementation(async (key: string) =>
      key === "cron:history:seller_ledger_repair" ? [JSON.stringify(run)] : [],
    );

    const read = await readJobHistory("seller-ledger-repair");
    expect(read.runs).toEqual([run]);
  });

  it("returns one run when the same run is held under all three keys", async () => {
    mockRedis.hgetall.mockResolvedValue(registry(["seller-ledger-repair"]));
    mockRedis.lrange.mockResolvedValue([JSON.stringify(run)]);

    const read = await readJobHistory("seller_ledger_repair");
    expect(read.runs).toEqual([run]);
  });

  it("reports a failed read when the registry cannot be read, rather than half a history", async () => {
    mockRedis.hgetall.mockRejectedValue(new Error("Connection is closed."));
    mockRedis.lrange.mockResolvedValue([JSON.stringify(run)]);

    const read = await readJobHistory("seller_ledger_repair");
    // Half a history presented as a history is worse than a refusal: the caller would show one run
    // and call the job quiet. The module's rule, applied to the key set as well as to the lists.
    expect(read).toEqual({ runs: [], readFailed: true });
  });

  it("asks the registry only for the job it was given", async () => {
    mockRedis.hgetall.mockResolvedValue(registry(["seller-ledger-repair", "case-sweep"]));
    mockRedis.lrange.mockResolvedValue([]);

    await readJobHistory("seller_ledger_repair");
    const keys = mockRedis.lrange.mock.calls.map((call) => call[0]);
    expect(keys).toContain("cron:history:seller-ledger-repair");
    expect(keys).toContain("cron:history:seller_ledger_repair");
    expect(keys).not.toContain("cron:history:case-sweep");
  });
});
