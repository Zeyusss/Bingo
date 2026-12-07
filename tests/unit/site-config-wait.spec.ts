// Row 574: the gateway's listener was gated on the site-config read, so a
// database that could not answer held the port shut for the driver's whole
// server-selection timeout - 30.4s measured against an unreachable host. A
// platform health check kills a container for less, and a person watching a
// silent deploy restarts it into the same hole.
//
// The rule pinned here: the read gets a deadline, the gateway listens either
// way, and the state is said out loud in one line instead of being inferred from
// a request that hangs.

import {
  DEFAULT_SITE_CONFIG_WAIT_MS,
  MAX_SITE_CONFIG_WAIT_MS,
  MIN_SITE_CONFIG_WAIT_MS,
  SITE_CONFIG_TIMEOUT_LINE,
  SITE_CONFIG_WAIT_MS,
  waitForConfig,
} from "../../apps/api-gateway/src/libs/site-config-wait";

// The wait is read once, at import, so a value from the environment is tested by
// loading the module again rather than by mutating a constant.
const waitWith = (value: string | undefined): number => {
  jest.resetModules();
  if (value === undefined) delete process.env.SITE_CONFIG_WAIT_MS;
  else process.env.SITE_CONFIG_WAIT_MS = value;
  const loaded = require("../../apps/api-gateway/src/libs/site-config-wait") as {
    SITE_CONFIG_WAIT_MS: number;
  };
  if (value === undefined) delete process.env.SITE_CONFIG_WAIT_MS;
  return loaded.SITE_CONFIG_WAIT_MS;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("counts a read that answers quickly as settled", async () => {
  await expect(waitForConfig(sleep(5), 1000)).resolves.toBe(true);
});

it("stops waiting at the deadline instead of holding the port", async () => {
  const started = Date.now();

  // A read that never answers: no timer of its own, so nothing is left running
  // after the deadline wins.
  await expect(waitForConfig(new Promise<never>(() => {}), 20)).resolves.toBe(false);

  // It returns at the deadline, not when the slow read finally lands.
  expect(Date.now() - started).toBeLessThan(1000);
});

it("counts a failed read as settled, so the caller logs it and moves on", async () => {
  await expect(waitForConfig(Promise.reject(new Error("P2010")), 1000)).resolves.toBe(true);
});

it("says it is listening anyway, and names what is missing until the read lands", () => {
  expect(SITE_CONFIG_TIMEOUT_LINE).toContain("Listening anyway");
  expect(SITE_CONFIG_TIMEOUT_LINE).toContain("category");
  // Not a refusal, and not a silence: either would send the reader looking for a
  // crash that did not happen.
  expect(SITE_CONFIG_TIMEOUT_LINE).not.toMatch(/refus|exiting|exit\(/i);
});

it("waits less than the driver's own timeout, which is the thing it is bounding", () => {
  expect(Number.isFinite(SITE_CONFIG_WAIT_MS)).toBe(true);
  expect(SITE_CONFIG_WAIT_MS).toBeGreaterThan(0);
  expect(SITE_CONFIG_WAIT_MS).toBeLessThan(30000);
});

it("falls back to the default for a value that is not a number", () => {
  // Number("abc") is NaN and setTimeout(NaN) fires at once, which would be
  // listen-first reached through a typo: no wait, the timeout line on every boot
  // of a healthy database, and requests served before the category tree exists.
  expect(waitWith("abc")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
  expect(waitWith("")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
  expect(waitWith("0")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
  expect(waitWith("-5")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
  expect(waitWith("Infinity")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
});

it("falls back to the default below the floor, including a fraction", () => {
  // 0.5 is finite and positive, and setTimeout(0.5) fires at 0ms - the same
  // listen-first failure as a typo, reached past a "positive number" check. A
  // timer at one millisecond is no better, and it is not rounded up: a caller
  // asking for it is asking for something that cannot work.
  expect(waitWith("0.5")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
  expect(waitWith("1")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
  expect(waitWith(String(MIN_SITE_CONFIG_WAIT_MS - 1))).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
  expect(waitWith("2500.5")).toBe(DEFAULT_SITE_CONFIG_WAIT_MS);
});

it("clamps an absurd value, so the window it removes cannot be put back", () => {
  // 60s would reintroduce the 30s silent boot this row exists to remove, and it
  // would look exactly like the hang it replaced.
  expect(waitWith("60000")).toBe(MAX_SITE_CONFIG_WAIT_MS);
  expect(MAX_SITE_CONFIG_WAIT_MS).toBeLessThan(30000);
});

it("keeps a sane value as given, including the floor itself", () => {
  expect(waitWith("2500")).toBe(2500);
  expect(waitWith(String(MIN_SITE_CONFIG_WAIT_MS))).toBe(MIN_SITE_CONFIG_WAIT_MS);
  expect(waitWith(String(MIN_SITE_CONFIG_WAIT_MS + 1))).toBe(MIN_SITE_CONFIG_WAIT_MS + 1);
  expect(MIN_SITE_CONFIG_WAIT_MS).toBeGreaterThan(0);
});
