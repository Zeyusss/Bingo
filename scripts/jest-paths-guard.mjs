// Runs the spec paths you name, and fails if any of them did not run.
//
// Why this exists: jest's positional arguments are regular expressions matched against the
// collected test paths, and a pattern that matches nothing is silently dropped as long as
// another pattern matches something. Measured on jest 30.5.2 with jest.unit.config.js,
// three classes of real path disappear that way and the run still exits 0:
//
//   a spec outside the config's roots      never collected (tests/integration holds 24)
//   a path that does not exist             a typo, or a file that was renamed
//   a path with a regex metacharacter      "+", "(" and ")" are pattern syntax, so the
//                                          pattern does not match its own file name
//
// The same path on its own is loud - "No tests found, exiting with code 1" - because then
// no other pattern matched. Behind a green path it is silent, and a failing spec left
// behind two green ones reports "2 passed, exit 0". The closing line names every pattern
// you typed, so the run reads as though it covered them.
//
// So: every argument is resolved to a literal file (directories are expanded from jest's
// own discovery), the run uses --runTestsByPath so nothing is a pattern - the flag
// scripts/check-spec-parse-gate.mjs already runs with - and the executed set is compared
// path for path with the requested set. A path that did not run is named, and the guard
// exits 1.
//
// Usage: node scripts/jest-paths-guard.mjs [--config <config>] <path>...
//        npm run test:unit:paths -- tests/unit/a.spec.ts tests/unit/b.spec.ts
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const configAt = args.indexOf("--config");
const config = configAt === -1 ? "jest.unit.config.js" : args[configAt + 1];
const paths = configAt === -1 ? args : [...args.slice(0, configAt), ...args.slice(configAt + 2)];
if (paths.length === 0) {
  console.error("usage: node scripts/jest-paths-guard.mjs [--config <config>] <path>...");
  process.exit(2);
}

const jest = (extra) => {
  const run = spawnSync("npx", ["jest", "-c", config, ...extra], { encoding: "utf8" });
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
};

// Jest's own discovery, as an independent list of what this config can collect.
const discovered = jest(["--listTests", "--json"]);
let manifest = [];
try {
  manifest = JSON.parse(discovered.stdout);
} catch {
  console.error("could not read jest's discovery list:", discovered.stdout.slice(0, 400));
  process.exit(2);
}
const collectable = new Set(manifest.map((p) => resolve(p)));

const requested = [];
const problems = [];
for (const raw of paths) {
  const abs = resolve(raw);
  if (!existsSync(abs)) {
    problems.push(`${raw}: no such file or directory`);
    continue;
  }
  if (statSync(abs).isDirectory()) {
    const under = [...collectable].filter((p) => p === abs || p.startsWith(abs + "/"));
    if (under.length === 0) problems.push(`${raw}: a directory this config collects nothing from`);
    requested.push(...under);
    continue;
  }
  if (!collectable.has(abs)) {
    problems.push(`${raw}: a spec file this config never collects (outside its roots, or not a test file)`);
    continue;
  }
  requested.push(abs);
}
if (problems.length) {
  for (const p of problems) console.error(`  ${p}`);
  console.error("Nothing was run: fix the paths above, then run this again.");
  process.exit(1);
}

const outFile = join(tmpdir(), `jest-paths-guard-${process.pid}.json`);
const run = jest(["--runTestsByPath", ...requested, "--json", `--outputFile=${outFile}`]);
let report = null;
try {
  report = JSON.parse(readFileSync(outFile, "utf8"));
} catch {
  report = null;
}
if (!report) {
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  console.error("The run produced no JSON report, so which paths ran cannot be checked.");
  process.exit(run.status || 1);
}

// Whether a file ran is a question about its tests, not about the word jest puts on the
// suite. A file holding one ordinary describe and one describe.skip is reported with suite
// status "focused" and assertions "passed,pending" - not "passed", and not "skipped" - so a
// rule that reads the suite status alone calls a file that plainly ran a file that did not.
// Jest can also emit more than one entry for one file, so the map is keyed by file and a
// file counts as run when any of its suites ran a test.
const byFile = new Map();
for (const suite of report.testResults) {
  const abs = resolve(suite.name);
  const entry = byFile.get(abs) ?? { ran: false, failed: false, suites: 0 };
  entry.suites += 1;
  if (suite.status === "failed") entry.failed = true;
  if (suite.status === "passed" || suite.status === "failed") entry.ran = true;
  if (suite.assertionResults.some((a) => a.status === "passed" || a.status === "failed")) entry.ran = true;
  byFile.set(abs, entry);
}
const ranFiles = requested.filter((p) => byFile.get(p)?.ran);
const skipped = requested.filter((p) => byFile.has(p) && !byFile.get(p)?.ran);
const missing = requested.filter((p) => !byFile.has(p));
for (const p of requested) {
  const shown = p.replace(process.cwd() + "/", "");
  const entry = byFile.get(p);
  if (entry?.ran) console.log(`  ${(entry.failed ? "failed" : "ran").padEnd(7)} ${shown}`);
  else if (entry) console.log(`  SKIPPED ${shown} (no test in it ran)`);
  else console.log(`  MISSING ${shown}`);
}
// Files, not suites: jest's own counters below count suites, and a file can hold several.
// Two different numbers under one word is how a guard's output stops being believed.
console.log(
  `\n${ranFiles.length} file(s) ran of ${requested.length} requested; ` +
    `${report.numPassedTestSuites} suite(s) passed, ${report.numFailedTestSuites} failed, ` +
    `${report.numPendingTestSuites} skipped; ` +
    // Tests, not only suites: a file with one `it` and one `it.skip` is a suite that passed,
    // and a closing line that stops at suites reads "0 skipped" while a test never ran. The
    // counts are the JSON report's own, so they cannot drift from what jest did.
    `${report.numPassedTests} test(s) passed, ${report.numFailedTests} failed, ` +
    `${report.numPendingTests} skipped, ${report.numTodoTests} todo.`
);
// A missing path is never legitimate: it was given, it exists, this config collects it,
// and jest did not report it. That always fails.
if (missing.length) {
  console.error(`\n${missing.length} requested path(s) did not run:`);
  for (const p of missing) console.error(`  ${p}`);
  process.exit(1);
}
// A skipped file is different. One `it.skip` file beside a file that ran is a legitimate
// shape, and failing it would teach people to route around a guard that sits in the unit
// chain. So a skip fails the run only when nothing ran at all - the run proved nothing and
// should say so - and otherwise it is named in its own line and the exit code is left to
// the files that did run.
if (ranFiles.length === 0) {
  console.error(`\nNothing ran: every requested path was skipped (${skipped.length}).`);
  process.exit(1);
}
process.exit(report.success ? 0 : 1);
