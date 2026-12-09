// Row 1387: a job that stopped running and a job that has not started yet both
// read as "Pending" on the cron dashboard, because nothing compares a last
// recorded run to the job's own cadence.
//
// The cadence is derived from the expression the service registered, as a
// duration rather than a clock time: a gap in milliseconds is the same in every
// timezone, so the check cannot be wrong by an offset the way a computed next-run
// instant can. The rule is the register's own: a job whose last recorded run is
// older than its interval plus slack is overdue.
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { jobCadenceOf, jobRunOverdue, runningHeartbeatOf } from "@packages/libs/job-runs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const cadence = (expression: string) => {
  const found = jobCadenceOf(expression);
  if (!found) {
    throw new Error(`${expression} has no cadence`);
  }
  return found;
};

describe("the cadence a registered expression runs at", () => {
  // Every shape registered in the tree, at the value each one actually uses.
  it.each([
    ["*/2 * * * *", 2 * MINUTE],
    ["*/10 * * * *", 10 * MINUTE],
    ["*/15 * * * *", 15 * MINUTE],
    ["*/30 * * * *", 30 * MINUTE],
    ["0 * * * *", HOUR],
    ["17 * * * *", HOUR],
    ["23 * * * *", HOUR],
    ["41 * * * *", HOUR],
    ["37 * * * *", HOUR],
    ["0 10 * * *", DAY],
    ["0 3 * * *", DAY],
    ["0 14 */3 * *", 3 * DAY],
    ["0 3 * * 0", 7 * DAY],
    ["0 4 1 * *", 31 * DAY],
  ])("%s is a %i ms gap", (expression, intervalMs) => {
    expect(cadence(expression).intervalMs).toBe(intervalMs);
  });

  it("reads a fixed day of the month as the longest month, not the shortest", () => {
    // 1 January to 1 February is 31 days. A 28-day interval would call a monthly
    // job overdue every February, which is the false alarm that makes an operator
    // stop reading the page.
    expect(cadence("0 4 1 * *").intervalMs).toBe(31 * DAY);
  });

  it("keeps the slack between a floor and a cap", () => {
    // Floor: a run that overruns its cadence makes node-cron's noOverlap skip the
    // tick that arrives during it, and a skipped tick leaves no record at all, so
    // a healthy slow run must not read as a stopped one.
    expect(cadence("*/2 * * * *").slackMs).toBe(10 * MINUTE);
    // Half an interval between the two ends.
    expect(cadence("0 * * * *").slackMs).toBe(30 * MINUTE);
    expect(cadence("*/15 * * * *").slackMs).toBe(10 * MINUTE);
    // Cap: a daily job is flagged within the hour after it should have run, not
    // half a day later.
    expect(cadence("0 10 * * *").slackMs).toBe(HOUR);
    expect(cadence("0 4 1 * *").slackMs).toBe(HOUR);
  });

  it("adds the slack to the interval to get the longest healthy gap", () => {
    expect(cadence("*/15 * * * *").allowedGapMs).toBe(15 * MINUTE + 10 * MINUTE);
    expect(cadence("0 10 * * *").allowedGapMs).toBe(DAY + HOUR);
  });

  it("refuses to guess a cadence it does not understand", () => {
    // No cadence means no staleness claim, which is the honest answer: a guessed
    // interval would either alarm on a healthy job or hide a stopped one.
    for (const expression of ["", "every day", "* * *", "0 0 0 0 0 0", "0 10 * * 1,3"]) {
      expect(jobCadenceOf(expression)).toBeNull();
    }
  });

  it("covers every job the tree registers", () => {
    // The check is only as good as this list: an expression shape nobody derived a
    // cadence for would silently never be flagged. So a new registration fails
    // here rather than going quiet.
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === ".next") continue;
          walk(path);
        } else if (entry.name.endsWith(".ts")) {
          files.push(path);
        }
      }
    };
    walk(join(__dirname, "../../apps"));

    const registrations: { file: string; name: string; expression: string }[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const pattern = /scheduleJob\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(source))) {
        registrations.push({ file, name: match[1], expression: match[2] });
      }
    }

    expect(registrations.length).toBeGreaterThanOrEqual(15);
    const undated = registrations.filter((entry) => jobCadenceOf(entry.expression) === null);
    expect(undated).toEqual([]);
  });
});

describe("a job whose last run is older than its own gap", () => {
  const now = new Date("2026-12-09T12:00:00.000Z");
  const ranAt = (msAgo: number) => new Date(now.getTime() - msAgo);

  it("is not overdue inside the gap", () => {
    const result = jobRunOverdue({
      expression: "*/15 * * * *",
      lastStartedAt: ranAt(24 * MINUTE),
      now,
    });

    expect(result.overdue).toBe(false);
    expect(result.overdueByMs).toBeNull();
    expect(result.intervalMs).toBe(15 * MINUTE);
  });

  it("is overdue once the gap and the slack are both gone", () => {
    const result = jobRunOverdue({
      expression: "*/15 * * * *",
      lastStartedAt: ranAt(25 * MINUTE + 1),
      now,
    });

    expect(result.overdue).toBe(true);
    expect(result.overdueByMs).toBe(1);
  });

  it("is not overdue exactly at the boundary", () => {
    expect(
      jobRunOverdue({ expression: "*/15 * * * *", lastStartedAt: ranAt(25 * MINUTE), now }).overdue,
    ).toBe(false);
  });

  it("says nothing about a job that has never run", () => {
    // Never-ran is Pending's job, and calling it overdue would put the two states
    // back together in the other direction.
    const result = jobRunOverdue({ expression: "*/15 * * * *", lastStartedAt: null, now });
    expect(result.overdue).toBe(false);
    expect(result.overdueByMs).toBeNull();
  });

  it("says nothing about an expression it cannot date", () => {
    const result = jobRunOverdue({
      expression: "0 10 * * 1,3",
      lastStartedAt: ranAt(30 * DAY),
      now,
    });
    expect(result.overdue).toBe(false);
    expect(result.intervalMs).toBeNull();
  });
});

describe("how long a run in flight keeps its mark alive", () => {
  // The mark is a heartbeat, not a fixed lifetime: too long and a dead process
  // keeps the row reading Running while the job is gone; too short and a run
  // longer than its mark reads Overdue while it is still working.
  it("refreshes at half the job's interval, and expires after three refreshes", () => {
    expect(runningHeartbeatOf("*/2 * * * *")).toEqual({ heartbeatMs: 60_000, ttlSeconds: 180 });
  });

  it("caps the refresh at a minute for every slower cadence, so a dead monthly job is not hidden for a month", () => {
    // A day or a month between runs must not mean a day or a month between
    // heartbeats: the mark would outlive the evidence.
    for (const expression of ["*/30 * * * *", "0 * * * *", "0 10 * * *", "0 3 * * 0", "0 4 1 * *"]) {
      expect(runningHeartbeatOf(expression)).toEqual({ heartbeatMs: 60_000, ttlSeconds: 180 });
    }
  });

  it("keeps the same three minutes for an expression it cannot date", () => {
    expect(runningHeartbeatOf("every day")).toEqual({ heartbeatMs: 60_000, ttlSeconds: 180 });
  });

  it("never asks Redis for a lifetime under a second", () => {
    // A one-minute cadence halves to thirty seconds, and a sub-second TTL would
    // expire the mark between two refreshes.
    const { heartbeatMs, ttlSeconds } = runningHeartbeatOf("* * * * *");
    expect(heartbeatMs).toBe(30_000);
    expect(ttlSeconds).toBe(90);
  });
});
