#!/usr/bin/env node
// Checks the guard itself: that it refuses a path it was given and did not run, and that
// it says so with an exit code rather than only in prose.
//
// Why this exists: the guard's whole value is the refusal. Change its process.exit(1) to
// process.exit(0) in the problems branch and every hand test of it still passes by
// reading - the messages are all still printed - while it silently stops refusing
// anything. Nothing else in the tree would notice. So the refusal is pinned here, in the
// same place and the same way as scripts/check-spec-parse-gate.mjs pins the parse gate:
// fixtures written into tests/unit for the length of the run, removed afterwards on
// failure too, spawning the real guard rather than importing it.
//
// The cases are the three ways a named path goes missing, both halves of the skipped-file
// rule, the mixed file that was misread, and the two shapes a failure hides in - each of them a
// way a run can report green without having done what it said:
//   two real specs                          exit 0, "2 suite(s) ran of 2 requested"
//   a path that does not exist              exit 1, "Nothing was run"
//   an existing spec outside the roots      exit 1, refused rather than silently dropped - jest
//                                           collects it from nowhere, so as a pattern it matches
//                                           nothing and the run is green about a file it never read
//   a file name with a regex metacharacter  exit 0, and it ran: "(" and ")" are pattern syntax,
//                                           so the old shape did not match its own file name
//   a failing spec behind two green ones    exit 1, and the failing file is named. This is the
//                                           decisive one: jest reports "2 passed, exit 0" for the
//                                           same three paths and only the guard says otherwise
//   a failing spec on its own               exit 1 - pinned separately, because the old shape
//                                           failed this one too ("No tests found") and for the
//                                           wrong reason
//   only a suite whose every test is skip   exit 1, named SKIPPED - the run proved nothing
//   one real spec beside that skipped suite exit 0, SKIPPED named - a legitimate it.skip
//                                           must not redden a guard that sits in test:unit
//   a file with a skipped describe and    exit 0, counted as run - jest calls that suite
//   one that ran                          "focused", and reading the status alone says it
//                                           did not run
//
// Run with: npm run test:paths-guard
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const guard = join(root, "scripts", "jest-paths-guard.mjs");
const fixtureA = join(root, "tests/unit/zz-paths-guard-a.spec.ts");
const fixtureB = join(root, "tests/unit/zz-paths-guard-b.spec.ts");
const fixtureSkipped = join(root, "tests/unit/zz-paths-guard-skipped.spec.ts");
// The fixture whose absence let a real bug through: one file, one ordinary describe and one
// describe.skip. Jest reports that suite as "focused", not "passed", so a guard that reads
// the suite status alone calls a file that ran a file that did not.
const fixtureMixed = join(root, "tests/unit/zz-paths-guard-mixed.spec.ts");
// A file that exists, is a spec, and is not under the config's roots - the shape of the 24
// integration specs as far as jest.unit.config.js is concerned.
const fixtureOutside = join(root, "tests/zz-paths-guard-outside.spec.ts");
// A real spec whose name carries regex syntax. As a positional pattern, `(meta)` is a group and
// the pattern does not match the file it was typed from.
const fixtureMeta = join(root, "tests/unit/zz-paths-guard-(meta).spec.ts");
// A spec that fails. The point of it is the run it hides behind, not its own red.
const fixtureFailing = join(root, "tests/unit/zz-paths-guard-failing.spec.ts");
// One test that runs and one that does not, in one file: the shape whose skip disappears from a
// closing line that counts suites instead of tests.
const fixturePartial = join(root, "tests/unit/zz-paths-guard-partial.spec.ts");

const run = (args) => {
  try {
    const stdout = execFileSync(process.execPath, [guard, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, output: stdout };
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    };
  }
};

const failures = [];
const check = (name, ok, detail) => {
  if (ok) {
    console.log(`paths guard: ${name}`);
    return;
  }
  console.log(`paths guard: ${name} - FAILED`);
  failures.push(`${name}: ${detail}`);
};

const a = "tests/unit/zz-paths-guard-a.spec.ts";
const b = "tests/unit/zz-paths-guard-b.spec.ts";
const skippedPath = "tests/unit/zz-paths-guard-skipped.spec.ts";
const mixedPath = "tests/unit/zz-paths-guard-mixed.spec.ts";
const outsidePath = "tests/zz-paths-guard-outside.spec.ts";
const metaPath = "tests/unit/zz-paths-guard-(meta).spec.ts";
const failingPath = "tests/unit/zz-paths-guard-failing.spec.ts";
const partialPath = "tests/unit/zz-paths-guard-partial.spec.ts";
// A second config whose roots are tests/integration. Nothing in it needs a database to be
// refused: the refusal happens before any run.
const integrationConfig = "jest.integration.config.js";

writeFileSync(fixtureA, 'it("a", () => { expect(1).toBe(1); });\n');
writeFileSync(fixtureB, 'it("b", () => { expect(1).toBe(1); });\n');
writeFileSync(fixtureSkipped, 'it.skip("skipped", () => { expect(1).toBe(1); });\n');
writeFileSync(fixtureOutside, 'it("outside", () => { expect(1).toBe(1); });\n');
writeFileSync(fixtureMeta, 'it("meta", () => { expect(1).toBe(1); });\n');
writeFileSync(fixtureFailing, 'it("fails", () => { expect(1).toBe(2); });\n');
writeFileSync(
  fixturePartial,
  'it("runs", () => { expect(1).toBe(1); });\nit.skip("never runs", () => { expect(1).toBe(2); });\n'
);
writeFileSync(
  fixtureMixed,
  'describe("the half that runs", () => { it("runs", () => { expect(1).toBe(1); }); });\n' +
    'describe.skip("the half that does not", () => { it("does not run", () => { expect(1).toBe(1); }); });\n'
);

try {
  const good = run([a, b]);
  check(
    "two real specs run and are counted as run",
    good.status === 0 && /2 file\(s\) ran of 2 requested/.test(good.output),
    `exit ${good.status}: ${good.output.trim().slice(0, 300)}`
  );

  const bad = run([a, "tests/unit/zz-paths-guard-missing.spec.ts"]);
  check(
    "a path that does not exist is refused, with an exit code",
    bad.status === 1 && /Nothing was run/.test(bad.output),
    `exit ${bad.status}: ${bad.output.trim().slice(0, 300)}`
  );

  const onlySkipped = run([skippedPath]);
  check(
    "a run where every requested suite is skipped fails and says nothing ran",
    onlySkipped.status === 1 && /SKIPPED/.test(onlySkipped.output) && /Nothing ran/.test(onlySkipped.output),
    `exit ${onlySkipped.status}: ${onlySkipped.output.trim().slice(0, 300)}`
  );

  const mixed = run([mixedPath, a]);
  check(
    "a file with one skipped describe and one that ran counts as run",
    mixed.status === 0 &&
      /2 file\(s\) ran of 2 requested/.test(mixed.output) &&
      !/SKIPPED/.test(mixed.output) &&
      !/did not run/.test(mixed.output),
    `exit ${mixed.status}: ${mixed.output.trim().slice(0, 400)}`
  );

  const partialSkip = run([a, skippedPath]);
  check(
    "a skipped suite beside one that ran is named, and does not fail the run",
    partialSkip.status === 0 && /SKIPPED/.test(partialSkip.output) && /1 file\(s\) ran of 2 requested/.test(partialSkip.output),
    `exit ${partialSkip.status}: ${partialSkip.output.trim().slice(0, 300)}`
  );

  const outside = run([outsidePath, a]);
  check(
    "an existing spec this config never collects is refused, not dropped",
    outside.status === 1 && /never collects/.test(outside.output) && /Nothing was run/.test(outside.output),
    `exit ${outside.status}: ${outside.output.trim().slice(0, 300)}`
  );

  const meta = run([metaPath]);
  check(
    "a file name carrying regex syntax is run rather than matched as a pattern",
    meta.status === 0 && /1 file\(s\) ran of 1 requested/.test(meta.output) && !/MISSING/.test(meta.output),
    `exit ${meta.status}: ${meta.output.trim().slice(0, 300)}`
  );

  const failingBehindGreen = run([a, b, failingPath]);
  check(
    "a failing spec behind two green paths fails the run, and is named",
    failingBehindGreen.status === 1 &&
      /3 file\(s\) ran of 3 requested/.test(failingBehindGreen.output) &&
      /failed\s+tests\/unit\/zz-paths-guard-failing\.spec\.ts/.test(failingBehindGreen.output),
    `exit ${failingBehindGreen.status}: ${failingBehindGreen.output.trim().slice(0, 400)}`
  );

  const failingAlone = run([failingPath]);
  check(
    "a failing spec on its own fails the run too, so the case above is not the only witness",
    failingAlone.status === 1 && /1 file\(s\) ran of 1 requested/.test(failingAlone.output),
    `exit ${failingAlone.status}: ${failingAlone.output.trim().slice(0, 300)}`
  );

  // The closing line has to count tests, not only suites. A file with one `it` and one
  // `it.skip` is a suite that passed, so a line that stops at suites says "0 skipped" while one
  // of the two tests never ran - measured on this fixture, which is why the counts are pinned.
  const partial = run([partialPath]);
  check(
    "the closing line counts the skipped tests, not only the skipped suites",
    partial.status === 0 && /1 test\(s\) passed/.test(partial.output) && /1 skipped/.test(partial.output),
    `exit ${partial.status}: ${partial.output.trim().slice(0, 400)}`
  );

  // --config was unpinned: no case passed it, so neither the argv split with a path on each side
  // of the flag nor a second config's roots was exercised.
  const configInTheMiddle = run([a, "--config", "jest.unit.config.js", b]);
  check(
    "--config between two paths still runs both of them",
    configInTheMiddle.status === 0 && /2 file\(s\) ran of 2 requested/.test(configInTheMiddle.output),
    `exit ${configInTheMiddle.status}: ${configInTheMiddle.output.trim().slice(0, 300)}`
  );

  // The refusal alone does not prove the flag was read: with `--config` swallowed into the paths,
  // it and its value become paths that cannot be collected, and the run still exits 1. So the
  // assertion separates the two - the fixture is named as the thing this config never collects,
  // and nothing is reported as a missing file, which is what the flag being misread produces.
  const otherConfig = run(["--config", integrationConfig, a]);
  check(
    "a path this second config never collects is refused, and the flag is not read as a path",
    otherConfig.status === 1 &&
      /never collects/.test(otherConfig.output) &&
      /Nothing was run/.test(otherConfig.output) &&
      !/no such file or directory/.test(otherConfig.output),
    `exit ${otherConfig.status}: ${otherConfig.output.trim().slice(0, 300)}`
  );
} finally {
  for (const fixture of [
    fixtureA,
    fixtureB,
    fixtureSkipped,
    fixtureMixed,
    fixtureOutside,
    fixtureMeta,
    fixtureFailing,
    fixturePartial,
  ]) {
    rmSync(fixture, { force: true });
  }
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
