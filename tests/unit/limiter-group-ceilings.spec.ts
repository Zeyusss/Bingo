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
import { stripComments } from "../../scripts/lib/strip-comments";
import path from "path";
import { gatewayLimiterMounts, LIMITER_WRAPPER_BUCKETS, LIMITER_GROUPS, bucketNames } from "../../scripts/check-route-guards";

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

// The env variables whose shipped defaults are the two numbers in the
// relationship, per group. Named here rather than derived from the group name: the
// table in the checker names what a group is, and this is where its numbers are
// read. A group with no entry fails the case below instead of going unchecked.
const GROUP_ENV: Record<string, [perMount: string, backstop: string]> = {
  api: ["RATE_LIMIT_API_MAX", "RATE_LIMIT_API_GLOBAL_MAX"],
  dashboard: ["RATE_LIMIT_DASHBOARD_MAX", "RATE_LIMIT_DASHBOARD_GLOBAL_MAX"],
};

// A group's buckets, not its mounts. The two are not the same list: /order and
// /order/api/cancel-order share one bucket, and the auth-api bucket is applied
// inside the /api wrapper with no mount line at all. Counting mounts would be
// right today by accident - one shared bucket counted twice, one missing bucket
// counted not at all - and wrong the moment a second mount reuses a bucket, which
// is exactly when a backstop that never binds would slip through.
const groupBuckets = (group: { name: string; buckets: string }) => {
  const mounted = gatewayLimiterMounts()
    .filter((mount) => mount.limiter.startsWith(`${group.buckets}.`))
    .map((mount) => mount.limiter);
  const wrapped = LIMITER_WRAPPER_BUCKETS.filter((entry: { group?: string }) => entry.group === group.name).map(
    (entry: { bucket: string }) => entry.bucket,
  );
  return new Set([...mounted, ...wrapped]);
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
  it("names the shipped defaults for every group in the table", () => {
    // A group the checker covers but this file has no numbers for is a relationship
    // nobody asserts, which is what the dashboard group was: 1,000 against 500 x 3
    // with nothing saying so.
    expect(Object.keys(GROUP_ENV).sort()).toEqual(LIMITER_GROUPS.map((group: { name: string }) => group.name).sort());
  });

  it("keeps every group's backstop above one mount's ceiling and below the sum of them", () => {
    for (const group of LIMITER_GROUPS as { name: string; backstop: string; buckets: string }[]) {
      const [perMountEnv, backstopEnv] = GROUP_ENV[group.name];
      const perMount = shippedDefault("rate-limiters.ts", perMountEnv);
      const backstop = shippedDefault("rate-limiters.ts", backstopEnv);
      const buckets = groupBuckets(group);

      expect({ group: group.name, buckets: buckets.size > 1 }).toEqual({ group: group.name, buckets: true });
      // Above one mount: spending a single mount's whole budget must not be what
      // trips the group.
      expect({ group: group.name, aboveOneMount: backstop > perMount }).toEqual({ group: group.name, aboveOneMount: true });
      // Below the sum: what a caller can reach by spreading across every bucket has
      // to be smaller than what the buckets would allow on their own.
      expect({ group: group.name, belowSum: backstop < perMount * buckets.size }).toEqual({
        group: group.name,
        belowSum: true,
      });
    }
  });

  it("pins each group's topology from the table, not a count of what is left", () => {
    // A count of mounts that still carry a limiter cannot tell "the group is
    // intact" from "two of the three are still there": dropping a mount and moving
    // one onto its own limiter both leave the count unchanged and both passed the
    // old pin. This reads the group's own bucket object and asks, for each bucket,
    // where it is mounted and whether its mount runs the group's backstop.
    const source = stripComments(fs.readFileSync(path.join(GATEWAY, "main.ts"), "utf8"));
    for (const group of LIMITER_GROUPS as { name: string; backstop: string; buckets: string }[]) {
      const names = bucketNames(source, group.buckets);
      expect({ group: group.name, readable: Array.isArray(names) && names.length > 0 }).toEqual({
        group: group.name,
        readable: true,
      });
      const wrapped = LIMITER_WRAPPER_BUCKETS.filter((entry: { group?: string }) => entry.group === group.name).map(
        (entry: { bucket: string }) => entry.bucket,
      );
      const mounts = gatewayLimiterMounts();
      for (const name of names as string[]) {
        const full = `${group.buckets}.${name}`;
        if (wrapped.includes(full)) continue;
        const on = mounts.filter((mount) => mount.limiter === full);
        // At least one mount carries it - a bucket nothing mounts is spending
        // nothing - and every mount that carries it runs the group backstop. A
        // bucket can be shared (/order and /order/api/cancel-order share one), so
        // the count is not pinned; where each one sits is.
        expect({ bucket: full, mounted: on.length > 0 }).toEqual({ bucket: full, mounted: true });
        for (const mount of on) {
          expect({
            bucket: full,
            mount: mount.prefix,
            runs: mounts.some((m) => m.prefix === mount.prefix && m.limiter === group.backstop),
          }).toEqual({ bucket: full, mount: mount.prefix, runs: true });
        }
      }
      // And the converse: no mount runs the group's backstop without one of its
      // buckets, so the backstop cannot sit over a mount that left the group.
      for (const mount of mounts.filter((m) => m.limiter === group.backstop)) {
        const bucketsOn = mounts.filter(
          (m) => m.prefix === mount.prefix && m.limiter.startsWith(`${group.buckets}.`),
        );
        expect({ mount: mount.prefix, buckets: bucketsOn.length }).toEqual({ mount: mount.prefix, buckets: 1 });
      }
    }
  });

  it("pins monitoring as one shared bucket, which is the shape 708 changes", () => {
    // The monitoring group mounts ONE limiter instance over two paths, so a caller
    // spending the budget on one path refuses itself on the other - the defect 663
    // and 664 fixed for api and dashboard, and what 708 is about here. The group has
    // no backstop today, so this case asserts nothing about one: it pins the
    // topology, and a split is what will make the relationship above apply.
    // Monitoring is 1,000 over two mounts, so a backstop would have to sit between
    // 1,000 and 2,000.
    const mounts = mountsCarrying("monitoringLimiter");
    expect(mounts).toHaveLength(2);
    for (const prefix of mounts) {
      expect({ prefix, limiters: limitersOn(prefix) }).toEqual({ prefix, limiters: ["monitoringLimiter"] });
    }
    // And the ceiling is a real number, so the group is bounded at all.
    expect(shippedDefault("main.ts", "RATE_LIMIT_MONITORING_MAX")).toBeGreaterThan(0);
  });
});
