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

const executed = new Map(report.testResults.map((t) => [resolve(t.name), t.status]));
const missing = requested.filter((p) => !executed.has(p));
for (const p of requested) {
  const status = executed.get(p);
  console.log(`  ${status ? status.padEnd(7) : "MISSING"} ${p.replace(process.cwd() + "/", "")}`);
}
console.log(
  `\n${executed.size} suite(s) ran of ${requested.length} requested; ${report.numPassedTestSuites} passed, ${report.numFailedTestSuites} failed.`
);
if (missing.length) {
  console.error(`\n${missing.length} requested path(s) did not run:`);
  for (const p of missing) console.error(`  ${p}`);
  process.exit(1);
}
process.exit(report.success ? 0 : 1);
