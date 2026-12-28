#!/usr/bin/env node
// Type-check the spec tree against a recorded baseline of its own errors.
//
// No project in this repo compiles the spec tree. tsconfig.json is a solution file
// with no files, scripts/typecheck.js covers every service and the two browser
// packages, and apps/auth-service/tsconfig.spec.json covers that app's specs
// inside src. The specs under tests/integration are in the same position and are
// compared here too, so a spec that does not compile fails the run rather than
// passing in the suite and appearing in a log. The jest transform does not close the gap either: it runs ts-jest
// with diagnostics off and isolatedModules on, so it transpiles each file alone
// and reports nothing. A spec the parser rejects runs green.
//
// The config is pinned in tests/tsconfig.specs.json and is part of the claim, not
// an implementation detail: the same tree reports a different number of errors
// with allowJs on, so the options are what "the specs type-check" means here.
//
// The baseline is a record, not a cache. This script never writes it: it compares
// against the file on disk and fails both ways - an error that is not in the
// baseline, and a baseline entry that no longer happens. So the number can only go
// down deliberately, in a commit that says so, which is the same shape as the
// count guard's allow-list and for the same reason. A baseline that regenerates
// itself is not a baseline; it is a rubber stamp.
//
//     node --max-old-space-size=2048 scripts/typecheck-specs.js [--list-outside]
//
// Errors outside the spec scopes (tests/unit and tests/integration) are counted,
// never compared: this config reads those files without each app's own tsconfig,
// so what it says about them is not the claim the type-check job makes. The count is printed and the list is behind
// --list-outside, because 279 lines of context in every run is how a team learns to
// scroll past the part of the log that matters. A gate people skip has stopped
// working whatever its exit code says.
//
// The heap flag is not optional. At Node's default heap the compiler aborts after
// about half a minute and prints no error at all, which reads as infrastructure
// rather than as a failure. Measured on a 2 GB box with nothing else running: 32s to
// the abort, 18-19s to the report with 2048 MB.
//
// A cap far above the machine is not itself the cause, and it is worth saying so
// because it is the obvious guess. Measured on the same 2 GB box with no swap: 8192
// returns rc 0 with 174 of 174 in 47s, and 1400 in 59s. The ceiling is only a
// ceiling; this compiler's need sits under either. What aborts a run is a ceiling
// that lets it grow past what the machine can back - which the default does - and
// memory pressure from whatever else is running. So: run this gate alone, and pick a
// cap the box can back rather than a large number, because a large number buys
// nothing here and tells you nothing when the run dies.
//
// What an abort looks like, so it is not read as a moved baseline: a
// COMPILER_DID_NOT_FINISH finding, and usually a STALE_BASELINE line about a file
// the run's own change never touched, because a killed compiler prints part of a
// list and the rest reads as errors that went away. Both together mean no result.
// A real STALE_BASELINE comes with a compiler that finished.
//
// So the two are reported apart rather than side by side. When the compiler does not
// finish, the first line says NO RESULT, the stale entries are counted and dropped
// instead of printed, and the exit status is 2 - not 1, which is a baseline that
// genuinely moved. Two boxes read the same output and concluded different things on
// 2026-12-12: one reported a heap abort, the other read 173 STALE_BASELINE lines as a
// baseline that had moved, because the crash was buried above them. A gate whose
// failure message names a reason other than the one it failed for is the defect this
// whole file exists to catch, and it had it.
//
// Exit: 0 clean, 1 a finding (a new error, or a baseline entry that no longer
// happens), 2 no result - the compiler did not finish, so nothing was compared.
//
// It comes in two shapes and both land in the same finding: an exit code of 134 from
// the abort above, or a signal kill, which arrives as `tsc exited null`. Neither is a
// flake to retry; the retry tells you the same thing until the memory the run needs is
// actually available.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const os = require("node:os");

const ROOT = path.join(__dirname, "..");
const CONFIG = "tests/tsconfig.specs.json";
const BASELINE = "tests/typecheck/spec-errors.baseline.json";
// The spec scopes this check compares. tests/integration used to sit outside
// them, so its errors were counted and printed and failed nothing - an
// integration spec that did not compile ran green in the suite and left the gate
// green too. Widening the include without widening this would only have moved
// those errors from "not compiled" to "compiled and ignored".
// tests/helpers is here for the same reason tests/integration was: this config compiles
// those files - every spec that imports a double pulls it into the program - and there is no
// other job that compares them. The comment above the outside count says an out-of-scope
// error is somebody else's comparison; for a helper there is no somebody else, so a type
// error in one was invisible to every gate in the repository.
const SCOPES = ["tests/unit/", "tests/integration/", "tests/helpers/"];
const SCOPE_LABEL = SCOPES.join(" and ");
const isInScope = (file) => SCOPES.some((scope) => file.startsWith(scope));

// Every error tsc reported, as file, code and message. The line and column are
// deliberately not part of the identity: they move whenever anything above them
// is edited, and a baseline keyed on them would go red for a comment.
function parseErrors(output) {
  const errors = [];
  for (const line of output.split("\n")) {
    const match = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
    if (match) errors.push({ file: match[1].split(path.sep).join("/"), line: Number(match[2]), code: match[4], message: match[5].trim() });
  }
  return errors;
}

// The identity is the triple, JSON-encoded rather than joined on a separator: tsc
// messages contain "|" inside rendered union types, and a separator that can appear
// in the message turns one entry into two and a passing run into a red one.
// tsc prints an absolute path when the module it cannot resolve sits outside the
// project: "../../scripts/check-route-guards" comes back as
// "/home/runner/work/Bingo/Bingo/scripts/check-route-guards.js". That puts the
// checkout directory inside the message and therefore inside the baseline key, so
// the same commit recorded in one worktree failed in another. Everything under the
// repo root is normalised back to a relative path, which is the form the message
// takes when node_modules sits inside the repo as it does in CI.
function normalise(message, rootDir) {
  return message.split(`${rootDir}/`).join("");
}

const keyOf = (error) => JSON.stringify([error.file, error.code, error.message]);
const partsOf = (key) => JSON.parse(key);

function countByKey(errors) {
  const counts = new Map();
  for (const error of errors) counts.set(keyOf(error), (counts.get(keyOf(error)) ?? 0) + 1);
  return counts;
}

// The comparison, in both directions. `new` is an error the baseline has never
// seen; `fixed` is a baseline entry with fewer occurrences than it records, which
// means the entry is stale and the number in the file is now a lie about the tree.
function compare(current, baseline) {
  const now = countByKey(current);
  const was = new Map(baseline.errors.map((entry) => [keyOf(entry), entry.count]));
  const added = [];
  const fixed = [];
  for (const [key, count] of now) {
    const recorded = was.get(key) ?? 0;
    if (count > recorded) {
      const [file, code, message] = partsOf(key);
      for (let i = 0; i < count - recorded; i++) added.push({ file, code, message });
    }
  }
  for (const [key, count] of was) {
    const current = now.get(key) ?? 0;
    if (current < count) {
      const [file, code, message] = partsOf(key);
      fixed.push({ file, code, message, recorded: count, now: current });
    }
  }
  return { added, fixed, total: current.length };
}

function runCompiler({ rootDir = ROOT } = {}) {
  const tsc = path.join(rootDir, "node_modules/typescript/bin/tsc");
  // The heap flag is passed down from this process, so the flag in the step is the
  // flag the compiler gets rather than a note next to it.
  const heap = process.execArgv.filter((arg) => arg.startsWith("--max-old-space-size"));
  const result = spawnSync(process.execPath, [...heap, tsc, "-p", CONFIG, "--noEmit", "--listFiles"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// The program's own file list, counted from what `--listFiles` prints before the compiler
// type-checks. A gate that prints clean without saying what it read cannot be told apart from one
// that read nothing, and the only way to tell used to be a second command by hand - which is how a
// clean run over an empty program came to be quoted as evidence. This counts what the compiler
// actually built rather than what the config promised, so it answers "did this cover the specs" in
// the same run that reports the errors.
const LISTED_UNIT = /(^|\/)tests\/unit\/[^()\n]+\.(ts|tsx)$/;
function countListedFiles(output) {
  return String(output ?? "")
    .split("\n")
    .map((line) => line.trim().replace(/\\/g, "/"))
    .filter((line) => LISTED_UNIT.test(line)).length;
}

function audit({ rootDir = ROOT, output, status } = {}) {
  const run = output === undefined ? runCompiler({ rootDir }) : { output, status };
  const unitFiles = countListedFiles(run.output);
  const all = parseErrors(run.output).map((error) => ({ ...error, message: normalise(error.message, rootDir) }));
  const scoped = all.filter((error) => isInScope(error.file));
  const outside = all.length - scoped.length;
  const baseline = JSON.parse(fs.readFileSync(path.join(rootDir, BASELINE), "utf8"));
  const { added, fixed, total } = compare(scoped, baseline);
  const findings = [
    ...added.map((error) => ({ kind: "NEW_ERROR", ...error })),
    ...fixed.map((error) => ({ kind: "STALE_BASELINE", ...error })),
  ];
  // A compiler that did not finish is a finding of its own: the abort prints no
  // error, so "no errors parsed" must never be read as "no errors". It is not a
  // flake to retry either - see the heap note at the top of this file. Fix the cap
  // and run it again; do not quote a pass from the run that aborted.
  if (run.status !== 0 && run.status !== 2) {
    findings.push({
      kind: "COMPILER_DID_NOT_FINISH",
      file: CONFIG,
      detail: `tsc exited ${run.status} and reported ${all.length} error(s); a heap abort looks exactly like this`,
    });
  }
  return {
    total,
    baseline: baseline.errors.reduce((sum, entry) => sum + entry.count, 0),
    outside,
    outsideErrors: all.filter((error) => !isInScope(error.file)),
    findings,
    status: run.status,
    unitFiles,
  };
}

// The two numbers a person needs before they know what to do about an abort: the cap this run
// asked for, and the memory the box actually has. Neither alone answers the question - a 2048 MB
// cap on a 1993 MB box says raise the box or split the program, while a 2048 MB cap on an 8 GB box
// says raise the flag - so the line names both, and a run with no flag says that instead of
// printing a zero.
function memoryLine({
  execArgv = process.execArgv,
  totalBytes = os.totalmem(),
  nodeOptions = process.env.NODE_OPTIONS,
} = {}) {
  // process.execArgv does not carry NODE_OPTIONS, so a cap set in the environment reads as no cap
  // at all - and the person deciding whether to raise the cap needs to know whether the invocation
  // or the environment is holding it. Node only accepts the `=` spelling, so that is the only one
  // looked for.
  const flag = /^--max-old-space-size=(\S+)$/;
  const mb = `${Math.round(totalBytes / 1024 / 1024)} MB total`;
  const onArgv = execArgv.map((arg) => flag.exec(arg)).find(Boolean);
  if (onArgv) return `${onArgv[1]} MB heap cap on a box with ${mb}`;
  const onEnv = String(nodeOptions ?? "")
    .split(/\s+/)
    .map((arg) => flag.exec(arg))
    .find(Boolean);
  if (onEnv) return `${onEnv[1]} MB heap cap from NODE_OPTIONS on a box with ${mb}`;
  return `no --max-old-space-size flag on a box with ${mb}`;
}

function report(result, { listOutside = false } = {}) {
  // A compiler that did not finish leaves no result, and the findings it leaves behind are
  // artefacts of the crash. They are counted and dropped rather than printed: printing them
  // beside the crash is how 173 STALE_BASELINE lines came to be read as a baseline that had
  // moved. The first line is the reason, because that is what a person reads.
  const crashed = result.findings.find((finding) => finding.kind === "COMPILER_DID_NOT_FINISH");
  if (crashed) {
    const dropped = result.findings.filter((finding) => finding.kind !== "COMPILER_DID_NOT_FINISH");
    console.log(
      "spec type-check: NO RESULT - the compiler did not finish, so nothing in this run is a statement about the baseline.",
    );
    console.log(`  ${crashed.detail}`);
    console.log(`  Memory: ${memoryLine()}.`);
    console.log(`  ${result.total} error(s) were parsed before it died; that number means nothing either.`);
    console.log(
      `  It had listed ${result.unitFiles} file(s) from tests/unit before it died. A killed compiler prints part of a list, so that is a floor and not a count - but a run that listed none is the shape to check the include for, crash or no crash.`,
    );
    if (dropped.length > 0) {
      console.log(
        `  ${dropped.length} finding(s) were dropped rather than printed: a killed compiler prints part of a list, and the rest reads as errors that went away.`,
      );
    }
    console.log(
      "  Fix the memory this run needs and run it again. Do not quote a pass, and do not quote a baseline change, from this run.",
    );
    return 2;
  }
  // A finished run that listed no unit file compared an empty program: nothing can be missing from
  // a program with nothing in it, so "ok" here is the quietest wrong answer this gate can give. It
  // is a NO RESULT, not a pass, whatever the compiler's exit status was.
  if (result.unitFiles === 0) {
    console.log(
      "spec type-check: NO RESULT - the compiler finished but listed no file under tests/unit, so a clean result here would be a statement about an empty program.",
    );
    console.log(`  ${CONFIG} is what the run read, and a program holding no unit spec has nothing to compare against the baseline.`);
    console.log(
      "  Check the include in that config. A compiler that was killed prints no file list either, so the memory line below is the other half of this answer.",
    );
    console.log(`  Memory: ${memoryLine()}.`);
    return 2;
  }
  console.log(
    `spec type-check: ${result.unitFiles} file(s) from tests/unit in the program; ${result.total} error(s) under ${SCOPE_LABEL}, ${result.baseline} recorded in the baseline`,
  );
  if (result.outside > 0) {
    console.log(
      `${result.outside} error(s) outside ${SCOPE_LABEL} were counted, not compared: this config reads those files without each app's own tsconfig, so the type-check job is what compares them. --list-outside prints them.`,
    );
    if (listOutside) {
      for (const error of result.outsideErrors) console.log(`  outside  ${error.file}  ${error.code} ${error.message}`);
    }
  }
  if (result.findings.length === 0) {
    console.log("ok");
    return 0;
  }
  console.log(`\n${result.findings.length} finding(s):`);
  for (const finding of result.findings) {
    if (finding.kind === "NEW_ERROR") console.log(`  NEW_ERROR  ${finding.file}  ${finding.code} ${finding.message}`);
    else if (finding.kind === "STALE_BASELINE") console.log(`  STALE_BASELINE  ${finding.file}  ${finding.code} ${finding.message} (recorded ${finding.recorded}, now ${finding.now})`);
    else console.log(`  ${finding.kind}  ${finding.file}  ${finding.detail}`);
  }
  return 1;
}

if (require.main === module) process.exit(report(audit(), { listOutside: process.argv.includes("--list-outside") }));

module.exports = { parseErrors, compare, audit, report, keyOf, normalise, memoryLine, countListedFiles };
