// A job that takes its claim with `acquireCronLock` keeps it until the TTL runs
// out: that function never gives it back. So the TTL has to be shorter than the
// shortest gap between two fires of that job's own schedule, or the next tick
// arrives with the claim still held and the run is skipped - silently, because a
// skipped cron returns early and nothing records that it happened.
//
// The abandoned-cart follow-up reminder is the case that found this: `0 14 */3 * *`
// fires on the 1st, 4th, ... 28th and 31st, so the shortest gap is the 24 hours
// from the 31st to the 1st, and its 71-hour TTL skipped the first run of every
// 31-day month (and February's 28th-to-1st). A TTL under "three days" looked right
// against a three-day schedule and was wrong against the schedule actually written.
//
// The gaps come from node-cron's own fire calculation, in the zone the job names,
// rather than from arithmetic over the cron's nominal interval. That difference is
// not decoration: in a zone with daylight saving a daily job's consecutive fires
// are 23 hours apart on the spring-forward day, because node-cron shifts the fire
// rather than skipping the missing hour. Every fixed-hour job in this tree names
// UTC, where the nominal gap is the real one - but a spec that computed the nominal
// gap would pass a job on Africa/Cairo with a 23-hour TTL, and this one fails it.
//
// The cron and the clock come from the job's own `scheduleJob` call and the TTL
// from its `acquireCronLock` argument, so nothing here is pinned to one job. A job
// that adopts `withCronClaim` leaves the list by itself, and the next job that
// schedules closer than its TTL fails here instead of being found by a report.

import fs from "fs";
import path from "path";
import { createTask } from "node-cron";
import { fixedHour, splitArgs, zoneOf } from "../../scripts/check-job-timezones";

const ROOTS = ["apps", "packages"];

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".next") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
};

const sourceFiles = (): Array<{ file: string; text: string }> =>
  ROOTS.flatMap((root) => walk(path.join(process.cwd(), root))).map((file) => ({
    file: path.relative(process.cwd(), file),
    text: fs.readFileSync(file, "utf8"),
  }));

/** The TTL arguments are arithmetic on numbers, or a const declared in the same file. */
const resolveTtl = (expr: string, text: string): number => {
  const withConsts = expr.replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, (name) => {
    const found = new RegExp(`const\\s+${name}\\s*=\\s*([^;]+);`).exec(text);
    if (!found) throw new Error(`cannot resolve ${name} in the file that uses it`);
    return `(${found[1]})`;
  });
  if (!/^[0-9+\-*/() .]+$/.test(withConsts)) throw new Error(`cannot evaluate TTL expression: ${expr}`);
  return Number(new Function(`return (${withConsts});`)());
};

/**
 * Fires to sample. 500 daily fires is over a year, so a schedule a day or longer
 * apart crosses both of that year's transitions; a faster schedule covers more.
 */
const FIRES = 500;

let probes = 0;

/**
 * The shortest gap between two consecutive fires, from node-cron itself, in the
 * zone the job names - the same library and the same clock that decide when the
 * job really runs. `createTask`, not `schedule`: schedule starts the task and
 * leaves a timer behind, and nothing here needs the job to run.
 */
const shortestGapMs = (expression: string, timezone?: string): number => {
  const task = createTask(expression, () => undefined, {
    name: `gap-probe-${process.pid}-${probes++}`,
    ...(timezone ? { timezone } : {}),
  });
  try {
    const fires = task.getNextRuns(FIRES).map((at: Date) => new Date(at).getTime());
    if (fires.length < 2) throw new Error(`no fires to measure for "${expression}"`);
    return fires.reduce(
      (shortest, at, index) => (index === 0 ? shortest : Math.min(shortest, at - fires[index - 1])),
      Number.POSITIVE_INFINITY,
    );
  } finally {
    void task.destroy();
  }
};

const hours = (ms: number): string => (ms / 3_600_000).toFixed(2);

const quoted = (raw?: string): string | undefined => {
  const match = /^\s*(['"`])([\s\S]*)\1\s*$/.exec(raw ?? "");
  return match ? match[2] : undefined;
};

type Schedule = { file: string; line: number; expression: string; timezone?: string; unresolved?: string };

/** Every `scheduleJob(name, cron, handler, options)` in the tree, by job name. */
const schedulesByName = (sources: Array<{ file: string; text: string }>): Map<string, Schedule> => {
  const byName = new Map<string, Schedule>();
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/scheduleJob\s*\(/g)) {
      const line = text.slice(0, match.index).split("\n").length;
      const args = splitArgs(text, text.indexOf("(", match.index));
      const name = quoted(args[0]);
      const expression = quoted(args[1]);
      if (!name || !expression) continue;
      const zone = zoneOf({ file, line, args });
      byName.set(name, {
        file,
        line,
        expression,
        timezone: typeof zone === "string" ? zone : undefined,
        unresolved:
          typeof zone === "symbol" ? `${file}:${line} timezone is an expression this spec cannot read` : undefined,
      });
    }
  }
  return byName;
};

type Pair = { name: string; file: string; expression: string; timezone?: string; ttlMs: number };

const lockAndSchedulePairs = (): { pairs: Pair[]; unresolved: string[] } => {
  const sources = sourceFiles();
  const byName = schedulesByName(sources);
  const pairs: Pair[] = [];
  const unresolved: string[] = [];
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/acquireCronLock\(\s*(['"])([^'"]+)\1\s*,\s*([^)]+?)\)/gs)) {
      const schedule = byName.get(match[2]);
      if (!schedule) continue;
      if (schedule.unresolved) unresolved.push(schedule.unresolved);
      pairs.push({
        name: match[2],
        file,
        expression: schedule.expression,
        timezone: schedule.timezone,
        ttlMs: resolveTtl(match[3], text),
      });
    }
  }
  return { pairs, unresolved };
};

const violations = (pairs: Pair[]): string[] =>
  pairs
    .map((pair) => ({ ...pair, gapMs: shortestGapMs(pair.expression, pair.timezone) }))
    .filter((pair) => pair.ttlMs >= pair.gapMs)
    .map(
      (pair) =>
        `${pair.name} (${pair.file}): TTL ${hours(pair.ttlMs)}h is not under the shortest gap in "${pair.expression}" on ${pair.timezone ?? "the process clock"}, which is ${hours(pair.gapMs)}h. Give the claim back with withCronClaim, or shorten the TTL.`,
    );

describe("a cron claim that is never given back must expire before the next run", () => {
  it("pairs the locks with their schedules, so this spec cannot pass by finding nothing", () => {
    const { pairs } = lockAndSchedulePairs();
    // Fifteen jobs take a claim with acquireCronLock today. A lower bound rather
    // than an exact count: the number changes as jobs adopt the releasing form, and
    // the floor is what catches a pairing that silently stopped working.
    expect(pairs.length).toBeGreaterThanOrEqual(15);
  });

  it("reads a clock for every fixed-hour job it pairs, rather than assuming one", () => {
    const { pairs, unresolved } = lockAndSchedulePairs();

    expect(unresolved).toEqual([]);
    const unnamed = pairs
      .filter((pair) => fixedHour(pair.expression) && !pair.timezone)
      .map((pair) => `${pair.name} (${pair.file})`);
    expect(unnamed).toEqual([]);
  });

  it("keeps every such TTL under the shortest gap between that job's fires", () => {
    expect(violations(lockAndSchedulePairs().pairs)).toEqual([]);
  });

  it("sees the gaps that make the rule bite, including the 31st to the 1st", () => {
    // The instrument, pinned: a comparison that could not see the month boundary
    // would pass every job above, so these are the numbers it has to produce.
    expect(shortestGapMs("0 14 */3 * *", "UTC")).toBe(24 * 3_600_000);
    expect(shortestGapMs("0 10 * * *", "UTC")).toBe(24 * 3_600_000);
    expect(shortestGapMs("0 3 * * 0", "UTC")).toBe(7 * 24 * 3_600_000);
    expect(shortestGapMs("0 4 1 * *", "UTC")).toBe(28 * 24 * 3_600_000);
    expect(shortestGapMs("*/15 * * * *")).toBe(15 * 60_000);
    expect(shortestGapMs("17 * * * *")).toBe(60 * 60_000);
  });

  it("measures the gap on the clock the job names, so a moving zone shortens it", () => {
    // The same expression, two clocks: UTC has no transitions, and Egypt's
    // spring-forward on the last Friday of April takes an hour out of the gap.
    expect(shortestGapMs("0 10 * * *", "UTC")).toBe(24 * 3_600_000);
    expect(shortestGapMs("0 10 * * *", "Africa/Cairo")).toBe(23 * 3_600_000);
    expect(shortestGapMs("0 10 * * *", "Europe/London")).toBe(23 * 3_600_000);
  });

  it("fails a job whose TTL fits the nominal gap but not the real one in its zone", () => {
    const cairo: Pair = {
      name: "synthetic-cairo",
      file: "synthetic.job.ts",
      expression: "0 10 * * *",
      timezone: "Africa/Cairo",
      ttlMs: 23 * 3_600_000,
    };

    const failures = violations([cairo]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("Africa/Cairo");
    expect(failures[0]).toContain("23.00h");
    // The control: the same TTL on the clock every job in this tree actually uses.
    // Without it, the failure above would be a statement about the TTL, not the zone.
    expect(violations([{ ...cairo, timezone: "UTC" }])).toEqual([]);
  });
});
