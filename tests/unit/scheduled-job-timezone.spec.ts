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
