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
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: mockRedis,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { audit_logs: { create: jest.fn(), findMany: jest.fn() } },
}));

import { getLastRunOfSchedule, recordJobRun } from "../../packages/libs/job-runs";

const run = { status: "Success" as const, startedAt: "2026-12-28T22:00:00.000Z", durationMs: 12 };

beforeEach(() => {
  jest.clearAllMocks();
  mockRedis.sadd.mockResolvedValue(1);
  mockRedis.set.mockResolvedValue("OK");
  mockRedis.lpush.mockResolvedValue(1);
  mockRedis.ltrim.mockResolvedValue("OK");
  mockRedis.get.mockResolvedValue(null);
  mockRedis.sismember.mockResolvedValue(0);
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
