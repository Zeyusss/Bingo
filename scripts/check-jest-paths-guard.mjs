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
// The five cases are the three ways a named path goes missing, plus both halves of the
// skipped-file rule and the mixed file that was misread:
//   two real specs                          exit 0, "2 suite(s) ran of 2 requested"
//   a path that does not exist              exit 1, "Nothing was run"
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

writeFileSync(fixtureA, 'it("a", () => { expect(1).toBe(1); });\n');
writeFileSync(fixtureB, 'it("b", () => { expect(1).toBe(1); });\n');
writeFileSync(fixtureSkipped, 'it.skip("skipped", () => { expect(1).toBe(1); });\n');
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
} finally {
  for (const fixture of [fixtureA, fixtureB, fixtureSkipped, fixtureMixed]) rmSync(fixture, { force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
