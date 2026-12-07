// A job that takes its claim with `acquireCronLock` keeps it until the TTL runs
// out: that function never gives it back. So the TTL has to be shorter than the
// shortest gap between two fires of that job's own schedule, or the next tick
// arrives with the claim still held and the run is skipped - silently, because a
// skipped cron returns early and nothing records that it happened.
//
// The abandoned-cart follow-up reminder is the case that found this: `0 14 */3 * *`
// fires on the 1st, 4th, ... 28th and 31st, so the shortest gap is the 24 hours
// from the 31st to the 1st, and its 71-hour TTL skipped the first run of every
// 31-day month (and February's 28th-to-1st). A TTL under "three days" looked
// right against a three-day schedule and was wrong against the schedule that is
// actually written.
//
// This computes both numbers from the source rather than pinning that one job:
// the cron comes from the job's own `scheduleJob` call and the TTL from its
// `acquireCronLock` argument, and the assertion is the comparison. A job that
// adopts `withCronClaim` leaves the list by itself, and the next job that
// schedules closer than its TTL fails here instead of being found by a report.

import fs from "fs";
import path from "path";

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

const fieldValues = (field: string, min: number, max: number): number[] => {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepRaw] = part.split("/");
    const step = stepRaw ? Number(stepRaw) : 1;
    let lo = min;
    let hi = max;
    if (range !== "*") {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = b === undefined ? (stepRaw ? max : Number(a)) : Number(b);
    }
    for (let value = lo; value <= hi; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
};

/**
 * The shortest gap between two consecutive fires, in UTC over four years - long
 * enough to cover a leap year and every month length. UTC because every job in
 * this tree that names a timezone names UTC, and a wall-clock gap is what the
 * TTL has to fit inside.
 */
const shortestGapMs = (cron: string, days = 366 * 4): number => {
  const [minuteF, hourF, domF, monthF, dowF] = cron.trim().split(/\s+/);
  const minutes = fieldValues(minuteF, 0, 59);
  const hours = fieldValues(hourF, 0, 23);
  const doms = fieldValues(domF, 1, 31);
  const months = fieldValues(monthF, 1, 12);
  const dows = fieldValues(dowF, 0, 6);
  const domRestricted = domF !== "*";
  const dowRestricted = dowF !== "*";

  let previous: number | null = null;
  let shortest = Number.POSITIVE_INFINITY;
  const start = Date.UTC(2026, 0, 1);
  for (let offset = 0; offset < days; offset++) {
    const day = new Date(start + offset * 86_400_000);
    if (!months.includes(day.getUTCMonth() + 1)) continue;
    const domOk = doms.includes(day.getUTCDate());
    const dowOk = dows.includes(day.getUTCDay());
    const dayOk =
      domRestricted && dowRestricted ? domOk || dowOk : domRestricted ? domOk : dowRestricted ? dowOk : true;
    if (!dayOk) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, minute);
        if (previous !== null) shortest = Math.min(shortest, at - previous);
        previous = at;
      }
    }
  }
  return shortest;
};

type Pair = { name: string; cron: string; ttlMs: number; gapMs: number; file: string };

const lockAndSchedulePairs = (): Pair[] => {
  const sources = sourceFiles();
  const crons = new Map<string, string>();
  for (const { text } of sources) {
    for (const match of text.matchAll(/scheduleJob\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3/gs)) {
      crons.set(match[2], match[4]);
    }
  }
  const pairs: Pair[] = [];
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/acquireCronLock\(\s*(['"])([^'"]+)\1\s*,\s*([^)]+?)\)/gs)) {
      const name = match[2];
      const cron = crons.get(name);
      if (!cron) continue;
      const ttlMs = resolveTtl(match[3], text);
      pairs.push({ name, cron, ttlMs, gapMs: shortestGapMs(cron), file });
    }
  }
  return pairs;
};

describe("a cron claim that is never given back must expire before the next run", () => {
  it("pairs the locks with their schedules, so this spec cannot pass by finding nothing", () => {
    const pairs = lockAndSchedulePairs();
    // Fifteen jobs take a claim with acquireCronLock today. A lower bound rather
    // than an exact count: the number changes as jobs adopt the releasing form,
    // and the floor is what catches a pairing that silently stopped working.
    expect(pairs.length).toBeGreaterThanOrEqual(15);
  });

  it("keeps every such TTL under the shortest gap between that job's fires", () => {
    const failures = lockAndSchedulePairs()
      .filter((pair) => pair.ttlMs >= pair.gapMs)
      .map(
        (pair) =>
          `${pair.name} (${pair.file}): TTL ${(pair.ttlMs / 3_600_000).toFixed(2)}h is not under the shortest gap in "${pair.cron}", which is ${(pair.gapMs / 3_600_000).toFixed(2)}h. Give the claim back with withCronClaim, or shorten the TTL.`,
      );
    expect(failures).toEqual([]);
  });

  it("sees the gaps that make the rule bite, including the 31st to the 1st", () => {
    // The instrument, pinned: a parser that cannot see the month boundary would
    // pass every job above, so these are the numbers it has to produce.
    expect(shortestGapMs("0 14 */3 * *")).toBe(24 * 3_600_000);
    expect(shortestGapMs("0 10 * * *")).toBe(24 * 3_600_000);
    expect(shortestGapMs("0 3 * * 0")).toBe(7 * 24 * 3_600_000);
    expect(shortestGapMs("0 4 1 * *")).toBe(28 * 24 * 3_600_000);
    expect(shortestGapMs("*/15 * * * *")).toBe(15 * 60_000);
    expect(shortestGapMs("17 * * * *")).toBe(60 * 60_000);
  });
});
