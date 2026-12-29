// Row 2104: the join between a real Redis failure and the page's readError.
//
// Every other case in the suite replaces `readCronJobSources` with a `jest.fn`, and the lookup's
// own throw is covered in job-runs-schedule-name.spec.ts. That left the chain tested in two halves
// with the join missing: if `readCronJobSources` swallowed a rejection and returned `readError:
// null`, the page would go back to answering "has not run yet" and nothing in the suite would
// notice - the original defect, at its source, unguarded.
//
// So these call the real function against a redis whose calls actually reject. No mock on the
// function itself.
jest.mock("@packages/libs/redis", () => {
  const api = {
    hgetall: jest.fn(),
    smembers: jest.fn(),
  };
  return { __esModule: true, default: api, ...api };
});

import redis from "@packages/libs/redis";
import { readCronJobSources } from "@packages/libs/job-runs";

const hgetall = redis.hgetall as unknown as jest.Mock;
const smembers = redis.smembers as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  hgetall.mockResolvedValue({});
  smembers.mockResolvedValue([]);
});

describe("the two lists the cron page is built from, read against a redis that fails", () => {
  it("reports the registry's rejection instead of answering a readable empty registry", async () => {
    hgetall.mockRejectedValue(new Error("Connection is closed."));

    const sources = await readCronJobSources();

    // The sentence the page prints, produced by the read rather than by a mock of it.
    expect(sources.readError).toContain("the job registry could not be read");
    expect(sources.readError).toContain("Connection is closed.");
    expect(sources.registry).toEqual([]);
  });

  it("reports the recorded-run index's rejection on its own, with the registry still read", async () => {
    smembers.mockRejectedValue(new Error("Command timed out"));

    const sources = await readCronJobSources();

    expect(sources.readError).toContain("the recorded-run index could not be read");
    expect(sources.readError).not.toContain("the job registry could not be read");
  });

  it("answers no failure when both lists are readable, so the flag means what it says", async () => {
    const sources = await readCronJobSources();

    expect(sources.readError).toBeNull();
  });
});
