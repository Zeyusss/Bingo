#!/usr/bin/env node
// Fails when a spec file on disk is not in the set jest collects for a config.
//
// Why this exists: scripts/jest-paths-guard.mjs proves that the paths it is GIVEN ran, and it takes
// the set it compares against from jest's own --listTests discovery. So it cannot see the direction
// that costs the most - a config that stops collecting a spec. A testPathIgnorePatterns entry, or a
// testMatch narrowed to a shape the tree has outgrown, shrinks the suite with every lane green: the
// suite reports fewer tests, the paths guard agrees because it asks the same discovery, and nothing
// compares the files on disk against what was collected. This is that comparison, for the configs CI
// actually runs.
//
// Per config it compares every file under the config's OWN roots whose name looks like a spec against
// the absolute paths jest prints for --listTests. A file on disk that jest does not list is a finding.
//
// Roots, testMatch and the ignore list are read from `--showConfig`, so this file holds no second copy
// of the config's numbers - the mistake that made the count in a comment stale for a day.
//
// The name convention is the one the repository uses, not jest's: `…spec` or `…test`, then
// .js/.jsx/.ts/.tsx/.mjs/.cjs/.mts/.cts. A file jest collects that does not match it is counted and
// printed as a note rather than silently dropped, because that is the walk admitting what it cannot
// see. A test file named outside both shapes is not compared at all; that is the limit, stated here
// rather than left to be discovered.
//
// Fail closed: a config that cannot be read, a roots directory that is not there, or a jest that
// prints nothing readable exits 2 and says which. Never 0 - a run that could not compare has not
// compared anything, and a green from it would be the shape this whole file exists to remove.
//
// Usage: node scripts/check-collected-specs.js [--config <path>]...
//        default: jest.unit.config.js jest.integration.config.js
// Exit: 0 every spec on disk is collected, 1 one is not, 2 the comparison could not be made.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_CONFIGS = ["jest.unit.config.js", "jest.integration.config.js"];
const SPEC_NAME = /\.(spec|test)\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(["node_modules", ".git"]);

const args = process.argv.slice(2);
const configs = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--config") {
    if (!args[i + 1]) {
      console.error("check-collected-specs: --config needs a path");
      process.exit(2);
    }
    configs.push(args[i + 1]);
    i += 1;
  } else {
    console.error(`check-collected-specs: unknown argument ${args[i]}`);
    process.exit(2);
  }
}
const toCheck = configs.length ? configs : DEFAULT_CONFIGS;

const jest = (config, extra) => spawnSync("npx", ["jest", "-c", config, ...extra], { encoding: "utf8" });

const walk = (dir, into) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), into);
    } else if (entry.isFile()) {
      into.push(join(dir, entry.name));
    }
  }
};

const unreadable = [];
const findings = [];
let compared = 0;

for (const config of toCheck) {
  const shown = jest(config, ["--showConfig", "--json"]);
  let resolved;
  try {
    resolved = JSON.parse(shown.stdout).configs[0];
  } catch {
    unreadable.push(
      `${config}: jest could not report this config's resolved settings, so what it collects cannot be compared.\n` +
        `  ${(shown.stderr || shown.stdout || "no output").trim().split("\n").slice(0, 3).join("\n  ")}`
    );
    continue;
  }
  const roots = (resolved.roots ?? []).map((root) => resolve(root));
  const missingRoots = roots.filter((root) => !existsSync(root) || !statSync(root).isDirectory());
  if (roots.length === 0 || missingRoots.length > 0) {
    unreadable.push(
      `${config}: ${roots.length === 0 ? "it declares no roots" : `these roots are not directories: ${missingRoots.join(", ")}`}`
    );
    continue;
  }

  const listed = jest(config, ["--listTests", "--json"]);
  let collectedPaths;
  try {
    collectedPaths = JSON.parse(listed.stdout);
    if (!Array.isArray(collectedPaths)) throw new Error("not an array");
  } catch {
    unreadable.push(
      `${config}: jest printed no readable --listTests list, so what it collects cannot be compared.\n` +
        `  ${(listed.stderr || listed.stdout || "no output").trim().split("\n").slice(0, 3).join("\n  ")}`
    );
    continue;
  }
  const collected = new Set(collectedPaths.map((path) => resolve(path)));
  // Shown relative to the config's own rootDir, so a finding reads as the path a reviewer recognises
  // whether this runs from the repo root or from a fixture directory.
  const shownPath = (path) => (path.startsWith(`${resolved.rootDir}/`) ? path.slice(resolved.rootDir.length + 1) : path);

  const onDisk = [];
  for (const root of roots) walk(root, onDisk);
  const specFiles = onDisk.filter((path) => SPEC_NAME.test(path));
  const notCollected = specFiles.filter((path) => !collected.has(path));
  const outsideConvention = [...collected].filter((path) => !SPEC_NAME.test(path));

  compared += 1;
  console.log(
    `  ${config}: ${specFiles.length} spec file(s) on disk under ${roots.map((root) => root.replace(`${process.cwd()}/`, "")).join(", ")}, ` +
      `${collected.size} collected, ${notCollected.length} not collected`
  );
  if (outsideConvention.length) {
    console.log(
      `    ${outsideConvention.length} collected file(s) do not match the name convention this walk uses, so a file of that shape would not be compared: ` +
        outsideConvention
          .slice(0, 3)
          .map(shownPath)
          .join(", ") +
        (outsideConvention.length > 3 ? ", ..." : "")
    );
  }
  for (const path of notCollected) {
    findings.push(`  NOT COLLECTED ${shownPath(path)} (config ${config})`);
  }
}

if (unreadable.length) {
  console.error(`check-collected-specs: ${unreadable.length} config(s) could not be compared, so this run proves nothing:`);
  for (const problem of unreadable) console.error(`  ${problem}`);
  process.exit(2);
}
if (compared === 0) {
  console.error("check-collected-specs: no config was compared, so this run proves nothing.");
  process.exit(2);
}
if (findings.length) {
  console.error(`\ncheck-collected-specs: ${findings.length} spec file(s) on disk are not collected by their config:`);
  for (const finding of findings) console.error(finding);
  console.error(
    "\nA spec nothing collects is a spec nothing runs. Fix the config's roots, testMatch or ignore list, or move the file where the config collects it."
  );
  process.exit(1);
}
console.log(`check-collected-specs: every spec on disk is collected, across ${compared} config(s)`);
