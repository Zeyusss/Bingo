// The abandoned-cart follow-up reminder takes a cron claim and must give it back
// when the run ends. It used `acquireCronLock`, which never releases, so its
// 71-hour TTL was the only thing that freed the claim - and that outlives the 24
// hours between the 31st and the 1st, which is how the first run of every 31-day
// month came to be skipped with nothing recorded.
//
// This drives the real cron-lock against a mocked Redis and asserts the release
// the run leaves behind: the claim key, the release script, and the token the
// claim itself wrote. Asserting that a function was called would pass for a job
// that calls it and does not release.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), eval: jest.fn(), get: jest.fn(), del: jest.fn(), pexpire: jest.fn() },
}));

const mockLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => mockLogger }));

const mockJobs: Record<string, { cron: string; run: () => Promise<unknown> }> = {};
jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  scheduleJob: (name: string, cron: string, run: any) => {
    mockJobs[name] = { cron, run };
    return { stop: jest.fn(), start: jest.fn() };
  },
}));

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));
jest.mock("../../apps/product-service/src/utils/cart-prune", () => ({
  sweepOrphanedCartLines: jest.fn(async () => ({})),
}));
const mockProcessAbandonedCarts = jest.fn(async () => ({ sent: 0, errors: 0 }));
jest.mock("../../apps/product-service/src/services/abandoned-cart.service", () => ({
  processAbandonedCarts: () => mockProcessAbandonedCarts(),
}));

import redis from "@packages/libs/redis";
import { RELEASE_IF_OURS } from "@packages/libs/cron-lock";
require("../../apps/product-service/src/jobs/cart-abandonment.job");

const cache = redis as any;
const claimKey = "cron-lock:cart-followup-reminder";

beforeEach(() => {
  jest.clearAllMocks();
  cache.set.mockResolvedValue("OK");
  cache.eval.mockResolvedValue(1);
});

it("gives the follow-up reminder's claim back when the run ends", async () => {
  await mockJobs["cart-followup-reminder"].run();

  expect(cache.set).toHaveBeenCalledWith(claimKey, expect.any(String), "PX", 71 * 60 * 60 * 1000, "NX");
  expect(mockProcessAbandonedCarts).toHaveBeenCalledTimes(1);

  const release = cache.eval.mock.calls.find((call: any[]) => call[0] === RELEASE_IF_OURS);
  expect(release).toBeTruthy();
  expect(release![2]).toBe(claimKey);
  // The token that releases is the one the claim wrote, so a claim that expired
  // mid-run cannot be released by the run that no longer owns it.
  expect(release![3]).toBe(cache.set.mock.calls[0][1]);
});

it("gives the claim back even when the run throws", async () => {
  mockProcessAbandonedCarts.mockImplementationOnce(async () => {
    throw new Error("smtp down");
  });

  await mockJobs["cart-followup-reminder"].run();

  expect(cache.eval.mock.calls.some((call: any[]) => call[0] === RELEASE_IF_OURS)).toBe(true);
});
