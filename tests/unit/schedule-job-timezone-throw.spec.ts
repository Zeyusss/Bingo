// A job scheduled at a fixed hour must name the clock it means (row 403's rule,
// enforced at registration).
//
// scripts/check-job-timezones.js reads the source tree and refuses a fixed-hour
// job with no timezone. It cannot see a cron passed as a constant: `const
// SCHEDULE = "0 3 * * *"` has no literal in the scheduleJob call for a scan to
// read. scheduleJob reads the value at the moment the job is registered, so it
// catches that case, and this spec is what holds both halves.
import fs from "fs";
import os from "os";
import path from "path";
import { scheduleJob, fixesAnHour, registeredJobs } from "../../packages/libs/lifecycle";
import { scanJobTimezones, fixedHour, expression, namesAClock } from "../../scripts/check-job-timezones";

const ROOT = path.join(__dirname, "../..");

const started: any[] = [];
const schedule = (name: string, expr: string, options?: any) => {
  const task = scheduleJob(name, expr, () => undefined, options);
  started.push(task);
  return task;
};

afterEach(() => {
  for (const task of started) task?.stop?.();
  started.length = 0;
});

describe("scheduleJob refuses a fixed hour on an unnamed clock", () => {
  it("throws, and says which job and what to add", () => {
    expect(() => schedule("tz-probe-daily", "0 3 * * *")).toThrow(/tz-probe-daily/);
    expect(() => schedule("tz-probe-daily", "0 3 * * *")).toThrow(/timezone: "UTC"/);
    expect(() => schedule("tz-probe-daily", "0 3 * * *")).toThrow(/check-job-timezones\.js/);
  });

  it("counts every shape the scan counts, not just a single hour", () => {
    // The shapes the scan was widened for: a list, a range, and a step over the
    // hour field. A throw that only knew "3" would pass the tree by luck.
    for (const expression of ["0 3,15 * * *", "0 9-17 * * *", "0 */6 * * *"]) {
      expect(() => schedule(`tz-probe-${expression}`, expression)).toThrow(/unnamed clock/);
    }
  });

  it("registers the same job once the clock is named", () => {
    expect(() => schedule("tz-probe-named", "0 3 * * *", { timezone: "UTC" })).not.toThrow();
    expect(registeredJobs()).toContain("tz-probe-named");
  });

  it("asks nothing of a job whose meaning does not depend on the clock", () => {
    expect(() => schedule("tz-probe-cadence", "*/15 * * * *")).not.toThrow();
    expect(() => schedule("tz-probe-hourly", "17 * * * *")).not.toThrow();
  });

  it("catches a cron passed as a constant, which a scan cannot read", () => {
    // Row 453's open half. The scheduleJob call below has no cron literal in it.
    const SCHEDULE = "0 3 * * *";

    expect(() => schedule("tz-probe-constant", SCHEDULE)).toThrow(/tz-probe-constant/);
  });

  it("refuses before it registers anything", () => {
    expect(() => schedule("tz-probe-not-registered", "0 4 * * *")).toThrow();
    expect(registeredJobs()).not.toContain("tz-probe-not-registered");
  });
});

// Row 453 was closed by the throw, not by teaching the scan to read constants.
// This pair is the pin on that decision: one fixture, both halves measured on the
// same input. The scan reports nothing on it - not even "cannot decide" - which
// is why the runtime line is load-bearing, and the throw refuses the very cron
// the scan stayed quiet about. Drop either half and one of these two fails.
describe("a cron the scan cannot read is a cron the scan does not cover", () => {
  const FIXTURES = path.join(__dirname, "fixtures/job-timezones");
  const JOB = path.join("apps/demo-service/src/jobs/constant.job.ts");

  // The fixtures carry a .txt suffix so no other scanner reads them; they are
  // deliberately shaped to defeat a text scan, and a finding inside one would be
  // that scan working.
  const materialise = () => {
    const to = fs.mkdtempSync(path.join(os.tmpdir(), "job-timezones-constant-"));
    const copy = (from: string, into: string) => {
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        const source = path.join(from, entry.name);
        if (entry.isDirectory()) {
          fs.mkdirSync(path.join(into, entry.name), { recursive: true });
          copy(source, path.join(into, entry.name));
        } else if (entry.name.endsWith(".ts.txt")) {
          fs.copyFileSync(source, path.join(into, entry.name.slice(0, -4)));
        } else {
          fs.copyFileSync(source, path.join(into, entry.name));
        }
      }
    };
    copy(path.join(FIXTURES, "constant"), to);
    return to;
  };

  it("the scan reports nothing on it, and does not even say it could not decide", () => {
    const result = scanJobTimezones(materialise());

    expect(result.calls).toHaveLength(1);
    // No literal in the call for it to read: this is the hole, stated as a
    // measurement rather than as a comment.
    expect(expression(result.calls[0])).toBeNull();
    expect(result.offenders).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("the throw refuses the same cron, so the fixture's hour cannot run unnamed", () => {
    const tree = materialise();
    const source = fs.readFileSync(path.join(tree, JOB), "utf8");
    const cron = /const CLEANUP_SCHEDULE = "([^"]+)"/.exec(source)?.[1];

    // The cron comes out of the fixture file, not out of this spec: the two
    // halves have to be looking at the same input for the pair to mean anything.
    expect(cron).toBe("0 3 * * *");
    expect(() => schedule("tz-probe-fixture-constant", cron as string)).toThrow(/unnamed clock/);
  });
});

describe("the two expressions of the rule agree", () => {
  const calls = scanJobTimezones(ROOT).calls
    .map((call: any) => ({ call, cron: expression(call) }))
    .filter((row: any) => typeof row.cron === "string");

  // Agreement is not correctness: both predicates miss "1-5/2", a range with a
  // step, which is three specific hours a day, and both accept "*\/1", which is
  // every hour and therefore a cadence that needs no clock. They agree on a wrong
  // answer in both cases, and a reader should not take "the two agree" as "the
  // rule is right".
  const naive = (cron: string) => {
    const fields = cron.trim().split(/\s+/);
    return fields.length >= 5 && /^\d+$/.test(fields[1]);
  };

  it("reads the whole tree, so a green run is not a scan of nothing", () => {
    expect(calls.length).toBeGreaterThanOrEqual(19);
  });

  it("agrees on every registration in the tree", () => {
    const disagreements = calls
      .filter(({ cron }: any) => fixesAnHour(cron) !== fixedHour(cron))
      .map(({ call, cron }: any) => `${call.file}:${call.line} ${cron}`);

    expect(disagreements).toEqual([]);
  });

  // The planted mutant, rather than an assertion of the conclusion. A predicate
  // that only knows a single hour agrees with the scan over this tree - every
  // fixed-hour job in it is a single hour - so the tree alone measures nothing.
  it("would not have caught a predicate that only knows a single hour", () => {
    expect(calls.filter(({ cron }: any) => naive(cron) !== fixedHour(cron))).toEqual([]);

    for (const cron of ["0 3,15 * * *", "0 9-17 * * *", "0 */6 * * *"]) {
      expect({ cron, naive: naive(cron) }).toEqual({ cron, naive: false });
      expect({ cron, scan: fixedHour(cron) }).toEqual({ cron, scan: true });
      // The two expressions of the rule, compared over the same shapes: if the
      // scan learns a shape the runtime predicate does not, this notices.
      expect({ cron, runtime: fixesAnHour(cron) }).toEqual({ cron, runtime: fixedHour(cron) });
    }
  });

  it("finds the fixed-hour jobs the scan finds, and every one names its clock", () => {
    const fixedHourCalls = calls.filter(({ cron }: any) => fixedHour(cron));

    expect(fixedHourCalls.length).toBeGreaterThan(0);
    const unnamed = fixedHourCalls
      .filter(({ call }: any) => !namesAClock(call))
      .map(({ call }: any) => `${call.file}:${call.line}`);
    expect(unnamed).toEqual([]);
  });
});
