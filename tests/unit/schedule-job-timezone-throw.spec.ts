// A job scheduled at a fixed hour must name the clock it means (row 403's rule,
// enforced at registration).
//
// scripts/check-job-timezones.js reads the source tree and refuses a fixed-hour
// job with no timezone. It cannot see a cron passed as a constant: `const
// SCHEDULE = "0 3 * * *"` has no literal in the scheduleJob call for a scan to
// read. scheduleJob reads the value at the moment the job is registered, so it
// catches that case, and this spec is what holds both halves.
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
