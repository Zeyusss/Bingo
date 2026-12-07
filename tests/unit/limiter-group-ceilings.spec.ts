/**
 * The group backstop, against the mounts it sits over.
 *
 * A per-mount bucket fixes one problem and creates another: it stops one busy
 * mount refusing a caller on every other mount, and it lifts one address's
 * ceiling from a single mount's limit to the sum of all of them. The backstop is
 * what keeps the total bounded, so it has to sit between the two numbers - above
 * any one mount's ceiling, or a caller who spends one mount is refused by the
 * group and the split bought nothing; below the sum, or it refuses nothing and is
 * decoration.
 *
 * No limiter spec can see that relationship. They set RATE_LIMIT_* before
 * requiring the factories, because they need small numbers to drive a real
 * limiter, so the shipped defaults are never the numbers under test - move the
 * api backstop above the sum of the mounts and every one of them stays green.
 * These cases read the defaults where they are written and the mounts where they
 * are mounted, so the relationship is the thing asserted rather than a number
 * that happens to hold today.
 */
import fs from "fs";
import path from "path";
import { gatewayLimiterMounts } from "../../scripts/check-route-guards";

const GATEWAY = path.join(__dirname, "../../apps/api-gateway/src");

// The default a limiter falls back to when its environment variable is unset.
// It throws rather than skipping: a default this case cannot read is the whole
// relationship going unchecked, and a silent skip here is the shape that let the
// backstop drift in the first place.
const shippedDefault = (file: string, env: string): number => {
  const source = fs.readFileSync(path.join(GATEWAY, file), "utf8");
  const found = new RegExp(`limitFromEnv\\(\\s*["']${env}["']\\s*,\\s*([0-9_]+)\\s*\\)`).exec(source);
  if (!found) {
    throw new Error(
      `${env} has no shipped default this test can read in ${file}. The backstop relationship is only checked where the numbers are written, so a default moved behind a constant needs a reader added here rather than this case deleted.`,
    );
  }
  return Number(found[1].replace(/_/g, ""));
};

const mountsCarrying = (limiter: string) =>
  gatewayLimiterMounts()
    .filter((mount) => mount.limiter === limiter || mount.limiter.startsWith(`${limiter}.`))
    .map((mount) => mount.prefix);

const limitersOn = (prefix: string) =>
  gatewayLimiterMounts()
    .filter((mount) => mount.prefix === prefix)
    .map((mount) => mount.limiter);

describe("a group backstop against the mounts under it", () => {
  it("keeps the api backstop above one mount's ceiling and below the sum of the mounts", () => {
    const perMount = shippedDefault("rate-limiters.ts", "RATE_LIMIT_API_MAX");
    const backstop = shippedDefault("rate-limiters.ts", "RATE_LIMIT_API_GLOBAL_MAX");
    const mounts = mountsCarrying("apiRouteLimiters");

    expect(mounts.length).toBeGreaterThan(1);
    // Above one mount: spending a single mount's whole budget must not be what
    // trips the group.
    expect(backstop).toBeGreaterThan(perMount);
    // Below the sum: what a caller can reach by spreading across every mount has
    // to be smaller than what the mounts would allow on their own.
    expect(backstop).toBeLessThan(perMount * mounts.length);
  });

  it("pins the dashboard and monitoring groups as one shared bucket each", () => {
    // Both groups mount ONE limiter instance over several paths, so a caller
    // spending the budget on one path refuses itself on the others - the same
    // defect 663 and 664 fixed for api, and what 708 is about for monitoring.
    // The pin is deliberate: when a group splits, this fails, and the split's
    // numbers belong beside the api case above. Monitoring today is 1,000 over
    // two mounts, so its backstop has to be above 1,000 and below 2,000.
    for (const group of [
      { name: "dashboard", limiter: "dashboardLimiter", env: "RATE_LIMIT_DASHBOARD_MAX" },
      { name: "monitoring", limiter: "monitoringLimiter", env: "RATE_LIMIT_MONITORING_MAX" },
    ]) {
      const mounts = mountsCarrying(group.limiter);
      expect({ group: group.name, moreThanOneMount: mounts.length > 1 }).toEqual({
        group: group.name,
        moreThanOneMount: true,
      });
      for (const prefix of mounts) {
        expect({ prefix, limiters: limitersOn(prefix) }).toEqual({ prefix, limiters: [group.limiter] });
      }
      // And the ceiling is a real number, so the group is bounded at all.
      expect(shippedDefault("main.ts", group.env)).toBeGreaterThan(0);
    }
  });
});
