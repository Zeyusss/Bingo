// Row 403: the one daily job with a wall-clock hour had no timezone. node-cron
// reads the expression in the process timezone, which is the container's, which
// nothing in this repo pins - so "3am" was whatever the base image happened to be
// set to, and a base-image change would move the abandoned-order cleanup and the
// digest it triggers without anything saying so.
//
// The rule the cart jobs establish by passing `{ timezone: "UTC" }` is the one
// this enforces: a fixed-hour job names its clock. Minute-level jobs do not care
// and are not asked to.
//
// The rules live in scripts/check-job-timezones.js, which runs from the CLI too.
// The fixture trees are the proof that each shape bites: a matcher that only
// recognises `3` in the hour field, or that cuts "0 3,15 * * *" in half at the
// comma, passes the real tree by luck and fails here.
import fs from "fs";
import os from "os";
import path from "path";
import {
  scanJobTimezones,
  report,
  fixedHour,
  namesAClock,
  expression,
  splitArgs,
  jobFilesOnDisk,
  unreadJobFiles,
  declaredGap,
  gapWalk,
  WALK_FROM,
  WALK_TO,
} from "../../scripts/check-job-timezones";

const ROOT = path.join(__dirname, "../..");
const FIXTURES = path.join(__dirname, "fixtures/job-timezones");

// The fixtures carry a .txt suffix so no other scanner reads them: they are
// deliberately wrong, and a finding inside one would be the rule working. The
// copy is what puts the extensions back.
const materialise = (name: string): string => {
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `job-timezones-${name}-`));
  const copy = (from: string, into: string) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(path.join(into, entry.name), { recursive: true });
        copy(source, path.join(into, entry.name));
      } else {
        fs.copyFileSync(source, path.join(into, entry.name.replace(/\.txt$/, "")));
      }
    }
  };
  copy(path.join(FIXTURES, name), to);
  return to;
};

let offending: string;
let clean: string;
beforeAll(() => {
  offending = materialise("offending");
  clean = materialise("clean");
});
afterAll(() => {
  fs.rmSync(offending, { recursive: true, force: true });
  fs.rmSync(clean, { recursive: true, force: true });
});

const call = (args: string[]) => ({ file: "x", line: 1, args });

describe("the shapes the matcher has to recognise", () => {
  it.each([
    ["3", true],
    ["3,15", true],
    ["9-17", true],
    ["*/3", true],
    ["*/6", true],
    ["*", false],
  ])("treats hour field %s as fixed: %s", (hour, expected) => {
    expect(fixedHour(`0 ${hour} * * *`)).toBe(expected);
  });

  it("keeps a multi-hour expression in one argument", () => {
    const args = splitArgs("scheduleJob('id', '0 3,15 * * *', handler, { timezone: 'UTC' })", 11);

    expect(expression(call(args))).toBe("0 3,15 * * *");
  });

  it("does not accept the word timezone in a comment as a clock", () => {
    expect(namesAClock(call(["'id'", "'0 6 * * *'", "handler", "/* timezone: UTC */ {}"]))).toBe(false);
  });

  it("does not accept the word timezone inside a string as a clock", () => {
    expect(namesAClock(call(["'id'", "'0 6 * * *'", "handler", "label('timezone: UTC')"]))).toBe(false);
  });

  it("accepts a real timezone option", () => {
    expect(namesAClock(call(["'id'", "'0 6 * * *'", "handler", "{ timezone: 'UTC' }"]))).toBe(true);
  });
});

describe("the fixture trees", () => {
  it("reports every fixed-hour job that names no clock, at any depth", () => {
    const { offenders } = scanJobTimezones(offending);

    expect(offenders.map((entry) => entry.split(" ")[0]).sort()).toEqual([
      "apps/demo-service/src/jobs/commented.job.ts:4",
      "apps/demo-service/src/jobs/deep/nested.job.ts:4",
      "apps/demo-service/src/jobs/multihour.job.ts:3",
      "apps/demo-service/src/jobs/step.job.ts:3",
      "apps/demo-service/src/jobs/templateCron.job.ts:4",
    ]);
  });

  it("reports a cron in a template literal, rather than skipping it in silence", () => {
    const { offenders } = scanJobTimezones(offending);

    expect(offenders.some((entry) => entry.includes("templateCron.job.ts"))).toBe(true);
  });

  it("lists a template literal it cannot read as undecided", () => {
    const { unresolved } = scanJobTimezones(offending);

    expect(unresolved.some((entry) => entry.includes("templateInterpolated.job.ts"))).toBe(true);
  });

  it("reports nothing where the fixed-hour job names its clock", () => {
    expect(scanJobTimezones(clean).offenders).toEqual([]);
  });

  // The whole point of the check: an answer the tool does not have must not look
  // like an answer of "nothing found". An unreadable cron fails the run.
  it("fails the run when a cron cannot be read, instead of passing on silence", () => {
    const lines: string[] = [];
    const collect = (line: string) => lines.push(line);
    const code = report(offending, collect, collect);

    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("could not decide");
  });

  it("passes the run where every fixed-hour job names its clock", () => {
    expect(report(clean, () => undefined, () => undefined)).toBe(0);
  });

  it("keeps an options object whose string ends in a backslash", () => {
    const { offenders, calls } = scanJobTimezones(clean);
    const escaped = calls.find((c) => (c.args[0] ?? "").includes("demo-escaped"));

    expect(offenders).toEqual([]);
    expect(escaped?.args.length).toBe(4);
    expect(namesAClock(escaped as never)).toBe(true);
  });
});

describe("the clock the gap is measured on", () => {
  // Row 650. The walk used to expand every cron in UTC, so a daily job on a daylight-saving clock
  // measured a clean 24 hours while the clock it runs on had one 25-hour day a year. The zone is a
  // real one and the transition is a real one: nothing here is mocked, and the number below is what
  // `Africa/Cairo` actually does in this window rather than what a fixture was told to say.
  it("measures a daily job in the zone it declares, not in UTC", () => {
    expect(gapWalk("0 3 * * *").worstMinutes).toBe(24 * 60);
    expect(gapWalk("0 3 * * *", "UTC").worstMinutes).toBe(24 * 60);
    // Cairo falls back at the end of October, so one day between two 03:00 runs is 25 hours long.
    expect(gapWalk("0 3 * * *", "Africa/Cairo").worstMinutes).toBe(25 * 60);
    // The spring-forward day is the other direction, and it must not be reported as a longer gap.
    expect(gapWalk("0 3 * * *", "Africa/Cairo").worstMinutes).toBeLessThan(26 * 60);
  });

  it("fails closed on a zone it cannot resolve, rather than measuring a UTC clock", () => {
    const walk = gapWalk("0 3 * * *", "Mars/Olympus");
    expect(walk.zoneError).toBeTruthy();
    expect(walk.fires).toBe(0);
  });

  it("reports a daily job on a daylight-saving clock whose declaration a UTC walk would pass", () => {
    const tree = materialise("dstZone");
    try {
      const result = scanJobTimezones(tree);
      expect(result.overruns.map((entry: string) => entry.split(" ")[0])).toEqual([
        "apps/demo-service/src/jobs/dailyInCairo.job.ts:7",
      ]);
      expect(result.overruns[0]).toContain("every 25h, and declares 1d");
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });

  it("passes the same job when it declares the gap its own clock has", () => {
    const tree = materialise("dstZoneDeclared");
    try {
      const result = scanJobTimezones(tree);
      expect(result.overruns).toEqual([]);
      expect(result.offenders).toEqual([]);
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });
});

describe("this repository", () => {
  it("reads every app's job directory", () => {
    const { files } = scanJobTimezones(ROOT);

    expect(files.some((f) => f.startsWith("apps/order-service/src/jobs/"))).toBe(true);
    expect(files.some((f) => f.startsWith("apps/product-service/src/jobs/"))).toBe(true);
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  it("every job scheduled at a fixed hour names its clock", () => {
    expect(scanJobTimezones(ROOT).offenders).toEqual([]);
  });

  // The gate against a lost subtree, held to the disk rather than to a number: a
  // walk that read every job file on disk has nothing unread, and one that lost a
  // subtree names what it lost.
  it("reads every job file that is on the disk", () => {
    const { files } = scanJobTimezones(ROOT);

    expect(unreadJobFiles(ROOT, files)).toEqual([]);
    expect(jobFilesOnDisk(ROOT).length).toBeGreaterThanOrEqual(10);
  });

  it("the abandoned-order cleanup runs on UTC, not on the container's clock", () => {
    const { calls } = scanJobTimezones(ROOT);
    const found = calls.find((c) => (c.args[0] ?? "").includes("order-cleanup-abandoned"));

    expect(found).toBeDefined();
    expect(expression(found!)).toBe("0 3 * * *");
    expect(namesAClock(found!)).toBe(true);
    expect(found!.args[3]).toContain("UTC");
  });
});

// The same defect as an empty csrf scan, in the job scanner: every offender it
// would report lives in a file it opened, so a walk that opens none reports none.
// The comparison against the disk is what makes "every fixed-hour job names its
// clock" mean something, and a floor of a chosen number is what it replaced.
describe("an empty scan is a failure", () => {
  it("refuses a root with no job files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-empty-"));
    fs.mkdirSync(path.join(root, "apps"), { recursive: true });
    const out: string[] = [];
    const err: string[] = [];
    expect(report(root, (line: string) => out.push(line), (line: string) => err.push(line))).toBe(1);
    expect(err.join("\n")).toContain("no job files under apps/*/src/jobs");
  });

  // A partial read is a mismatch, not a smaller number: the file the walk did not
  // read is on the disk for the same glob, and it is named.
  it("names a job file the walk did not read", () => {
    const { files } = scanJobTimezones(ROOT);
    const dropped = files[0];
    const unread = unreadJobFiles(ROOT, files.filter((file: string) => file !== dropped));

    expect(unread).toEqual([dropped.split(path.sep).join("/")]);
  });
});

// The second half of the rule: naming a clock says when a job runs, not how far
// apart its runs may fall. "0 14 */3 * *" is the shape that made this necessary -
// a step in the day-of-month field reads as "every three days" and fires one day
// apart at every month end - and the numbers below are what the walk actually
// finds, not what the expression looks like it says.
describe("the gap a schedule declares", () => {
  it("measures the expression rather than its name", () => {
    expect(gapWalk("0 14 */3 * *").worstMinutes).toBe(72 * 60);
    expect(gapWalk("0 14 */2 * *").worstMinutes).toBe(48 * 60);
    expect(gapWalk("0 14 * * 1,4").worstMinutes).toBe(96 * 60);
    expect(gapWalk("0 4 1 * *").worstMinutes).toBe(31 * 24 * 60);
    expect(gapWalk("0 10 * * *").worstMinutes).toBe(24 * 60);
    expect(gapWalk("*/15 * * * *").worstMinutes).toBe(15);
  });

  it("refuses an expression it cannot expand instead of guessing at it", () => {
    expect(gapWalk("0 10 * *")).toBeNull();
    expect(gapWalk("0 10 * * 1-9")).toBeNull();
    expect(gapWalk("0 10 * * */0")).toBeNull();
  });

  it("reads the declaration in the comment block above the call", () => {
    const text = ["// a note", "// max-gap: 2d", "const job = scheduleJob(", "  'id', '0 14 */2 * *'"].join("\n");

    expect(declaredGap(text, 3)).toBe(2 * 24 * 60);
    expect(declaredGap(["const job = scheduleJob(", "  'id', '0 10 * * *'"].join("\n"), 1)).toBeNull();
    // A declaration separated from the call by anything but a comment is not
    // beside the call: a blank line ends the block, and so does code.
    expect(declaredGap(["// max-gap: 1d", "", "const job = scheduleJob("].join("\n"), 3)).toBeNull();
  });

  it("fails a schedule that declares no gap", () => {
    const lines: string[] = [];
    const code = report(materialise("gap"), (line: string) => lines.push(line), (line: string) => lines.push(line));

    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("declares no maximum gap");
    expect(lines.join("\n")).toContain("noDeclaration.job.ts");
  });

  it("fails a schedule that fires further apart than it declares", () => {
    const lines: string[] = [];
    report(materialise("gap"), (line: string) => lines.push(line), (line: string) => lines.push(line));

    expect(lines.join("\n")).toContain("fires at worst every 3d, and declares 1d");
    expect(lines.join("\n")).toContain("tooSmall.job.ts");
  });

  it("fails a schedule that never fires, instead of reading its silence as a zero gap", () => {
    // "0 0 30 2 *" fires in no month at all. The walk has no gap to measure, and a
    // zero is inside every declaration, so this passed every check until the empty
    // set was asked about directly.
    const lines: string[] = [];
    const code = report(materialise("gap"), (line: string) => lines.push(line), (line: string) => lines.push(line));

    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("never fires between");
    expect(lines.join("\n")).toContain("neverFires.job.ts");
    expect(gapWalk("0 0 30 2 *").fires).toBe(0);
    // One fire is the same defect wearing a different count, and the widened window is
    // what made it reachable: leap day fires exactly once inside it.
    expect(gapWalk("0 0 29 2 *").fires).toBe(1);
    expect(lines.join("\n")).toContain("oneFire.job.ts");
    expect(lines.join("\n")).toContain("fires once between");
  });

  it("walks a window that holds both a 28-day and a 29-day February", () => {
    // The comment on WALK_FROM claimed both and the window stopped on 2028-01-01,
    // one month short of the leap February it named.
    const span = (from: number, to: number) => {
      const days: string[] = [];
      for (let d = from; d < to; d += 24 * 60 * 60 * 1000) days.push(new Date(d).toISOString().slice(0, 7));
      return days;
    };
    const months = span(WALK_FROM, WALK_TO);
    expect(months).toContain("2027-02");
    expect(months).toContain("2028-02");
    // Seventeen months from 2026-11 to 2028-03, so every month end is crossed at least
    // twice inside the walk. The earlier line here asserted December has 31 days, which
    // says nothing about the window at all.
    expect(new Set(months).size).toBe(17);
    expect(months[0]).toBe("2026-11");
    expect(months[months.length - 1]).toBe("2028-03");
  });

  it("keeps every job's lock shorter than the period it guards", () => {
    // A lock longer than its period is a schedule that skips a fire whenever a run
    // dies holding the lease, and the effective gap becomes two periods. The cart
    // follow-up kept 71 hours from its old 72-hour period after the period became 48,
    // which made a four-day gap against a two-day declaration.
    const source = fs.readFileSync(
      path.join(ROOT, "apps/product-service/src/jobs/cart-abandonment.job.ts"),
      "utf8"
    );
    const lock = source.match(/acquireCronLock\('cart-followup-reminder',\s*([0-9]+)\s*\*\s*60\s*\*\s*60\s*\*\s*1000\)/);
    expect(lock).not.toBeNull();
    const lockHours = Number(lock![1]);
    expect(lockHours).toBeLessThan(48);
  });

  it("every schedule in this repository declares a gap it stays inside", () => {
    const { undeclared, overruns, calls, neverFires } = scanJobTimezones(ROOT);

    expect(undeclared).toEqual([]);
    expect(overruns).toEqual([]);
    expect(neverFires).toEqual([]);
    // A scan that read no calls would satisfy both lines above for the wrong
    // reason, so the number of schedules it actually walked is held here too.
    expect(calls.length).toBeGreaterThanOrEqual(20);
    // Annotated because `calls` comes from a JavaScript module: the parameter would
    // otherwise be an implicit any, which typecheck-changed-specs refuses.
    expect(calls.every((call: { declared: number | null }) => call.declared !== null)).toBe(true);
  });

  it("declares the gap it measures, not merely one it stays inside", () => {
    // The rule is `worst > declared`, so a 26-hour declaration passes as silently as the 25
    // this job actually has: the guard catches a declaration that is too tight and not one that
    // is too generous. Pinned here for the one job whose gap a daylight-saving night changes,
    // because 25 is the tight value rather than merely a number above 24.
    const source = fs.readFileSync(
      path.join(ROOT, "apps/order-service/src/jobs/case-photo-sweep.schedule.ts"),
      "utf8"
    );
    const cron = source.match(/"(0 [^"]*)"/);
    expect(cron).not.toBeNull();
    const zone = source.match(/timezone:\s*"([^"]+)"/);
    expect(zone).not.toBeNull();
    const walk = gapWalk(cron![1], zone![1]);
    expect(walk).not.toBeNull();
    expect(walk!.worstMinutes).toBe(25 * 60);
    expect(source).toContain("max-gap: 25h");
  });
});

// The zone name is written twice - the schedule option and the audit line - and until this case
// existed nothing compared them. A change to either one alone left the record disagreeing with the
// clock, and both directions were measured on the real tree at 9608948c: the old guard exited 0 with
// either literal changed, because it only ever read the schedule option and only for validity.
describe("the two literals that name one clock", () => {
  const write = (root: string, relative: string, body: string) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const tree = (jobZone: string, auditZone: string) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "job-timezones-pair-"));
    write(
      root,
      "apps/order-service/src/jobs/case-photo-sweep.schedule.ts",
      `// max-gap: 1d\nscheduleJob("photo-sweep", "0 3 * * *", handler, { timezone: "${jobZone}" });\n`
    );
    write(
      root,
      "apps/auth-service/src/utils/auth.helper.ts",
      `const line = new Date().toLocaleString("en-GB", { timeZone: "${auditZone}" });\n`
    );
    return root;
  };

  it("says nothing when the schedule and the audit line name the same zone", () => {
    const root = tree("Africa/Cairo", "Africa/Cairo");
    expect(scanJobTimezones(root).zoneDisagreements).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names both literals when the audit line's zone changes", () => {
    const root = tree("Africa/Cairo", "Africa/Nairobi");

    const { zoneDisagreements, displayZone } = scanJobTimezones(root);

    expect(displayZone).toEqual({ state: "read", zone: "Africa/Nairobi", line: 1 });
    expect(zoneDisagreements).toHaveLength(1);
    expect(zoneDisagreements[0]).toContain("case-photo-sweep.schedule.ts:2 names Africa/Cairo");
    expect(zoneDisagreements[0]).toContain("auth.helper.ts:1 names Africa/Nairobi");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names both literals when the schedule's zone changes", () => {
    const root = tree("Africa/Nairobi", "Africa/Cairo");

    const { zoneDisagreements } = scanJobTimezones(root);

    expect(zoneDisagreements).toHaveLength(1);
    expect(zoneDisagreements[0]).toContain("case-photo-sweep.schedule.ts:2 names Africa/Nairobi");
    expect(zoneDisagreements[0]).toContain("auth.helper.ts:1 names Africa/Cairo");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails a run that should have compared them and could not", () => {
    // A tree with jobs and no audit line is a scan that could not make the comparison, which is not
    // the same fact as two literals that agree.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "job-timezones-pair-absent-"));
    write(
      root,
      "apps/order-service/src/jobs/case-photo-sweep.schedule.ts",
      `// max-gap: 1d\nscheduleJob("photo-sweep", "0 3 * * *", handler, { timezone: "Africa/Cairo" });\n`
    );

    const lines: string[] = [];
    const code = report(root, (line: string) => lines.push(line), (line: string) => lines.push(line), {
      requireDisplaySite: true,
    });

    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("is not on this tree");
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The audit line names its zone through the constant now, not as a literal, and a scan that
  // could only read literals refused the tree it was meant to check. It resolves the constant from
  // the one place that defines it - which is reading the value, not re-implementing it - and it
  // still fails closed when that definition is missing or ambiguous, because a comparison against
  // nothing is the failure this arm exists to catch.
  const treeWithConstant = (jobZone: string, constantZone: string | null, definitions = 1) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "job-timezones-constant-"));
    write(
      root,
      "apps/order-service/src/jobs/case-photo-sweep.schedule.ts",
      `// max-gap: 1d\nscheduleJob("photo-sweep", "0 3 * * *", handler, { timezone: "${jobZone}" });\n`
    );
    write(
      root,
      "apps/auth-service/src/utils/auth.helper.ts",
      `const line = new Date().toLocaleString("en-GB", { timeZone: MARKETPLACE_TIME_ZONE });\n`
    );
    if (constantZone !== null) {
      for (let i = 0; i < definitions; i += 1) {
        write(root, `packages/utils/zone-${i}.ts`, `export const MARKETPLACE_TIME_ZONE = "${constantZone}";\n`);
      }
    }
    return root;
  };

  it("reads the audit line's zone through the one constant that defines it", () => {
    const root = treeWithConstant("Africa/Cairo", "Africa/Cairo");

    const { displayZone, zoneDisagreements } = scanJobTimezones(root);

    expect(displayZone).toMatchObject({ state: "read", zone: "Africa/Cairo", via: "MARKETPLACE_TIME_ZONE" });
    expect(displayZone).toHaveProperty("definedAt", "packages/utils/zone-0.ts:1");
    expect(zoneDisagreements).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("compares the zone the constant defines, so moving it alone is a finding", () => {
    const root = treeWithConstant("Africa/Cairo", "Africa/Lagos");

    const { zoneDisagreements } = scanJobTimezones(root);

    expect(zoneDisagreements).toHaveLength(1);
    expect(zoneDisagreements[0]).toContain("names Africa/Cairo while");
    expect(zoneDisagreements[0]).toContain("names Africa/Lagos");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails closed when the constant has two definitions", () => {
    const root = treeWithConstant("Africa/Cairo", "Africa/Cairo", 2);

    const lines: string[] = [];
    const code = report(root, (line: string) => lines.push(line), (line: string) => lines.push(line), {
      requireDisplaySite: true,
    });

    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("names MARKETPLACE_TIME_ZONE, and this tree carries 2 definition(s) of it");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails closed when the constant has no definition", () => {
    const root = treeWithConstant("Africa/Cairo", null);

    const lines: string[] = [];
    const code = report(root, (line: string) => lines.push(line), (line: string) => lines.push(line), {
      requireDisplaySite: true,
    });

    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("carries 0 definition(s) of it");
    fs.rmSync(root, { recursive: true, force: true });
  });
});
