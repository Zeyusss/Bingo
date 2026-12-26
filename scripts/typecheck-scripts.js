#!/usr/bin/env node
// Type-checks the TypeScript under scripts/ and prints the files it measured.
//
// Why this exists: the scripts in this folder are programs, and nothing compiled them. The whole-tree
// spec type-check reads tests/, scripts/typecheck.js reads every service, every *-ui app and the three
// package projects, and neither reads this folder - so a script with a lost import or a drifted
// declaration was found by running it, which is how two files in #2203 were checked by hand.
//
// The list is the point, not decoration. A green that does not name what it measured is the failure
// this repository has paid for more than once: the check reads green, and the reason is that it
// compiled nothing. So the run prints how many files it saw, which of them are this folder's, and
// exits 1 when that second number is zero - a config that stopped matching is a broken instrument,
// not a clean tree.
//
// Exit codes: 0 clean, 1 type errors or nothing measured, 2 the compiler could not run.
const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { dirname, join, sep } = require("node:path");

const root = join(__dirname, "..");
const config = join(__dirname, "tsconfig.json");
const scriptsDir = __dirname + sep;

let tscBin;
try {
  tscBin = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
} catch (error) {
  console.error(`typecheck-scripts: typescript is not installed, so nothing was compiled (${error.message})`);
  process.exit(2);
}
if (!existsSync(config)) {
  console.error(`typecheck-scripts: ${config} is missing, so there is no project to compile`);
  process.exit(2);
}

let output = "";
let status = 0;
try {
  output = execFileSync(process.execPath, [tscBin, "-p", config, "--noEmit", "--listFiles"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (error) {
  status = typeof error.status === "number" ? error.status : 2;
  output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
}

// With --listFiles the compiler prints one absolute path per line. An error line carries a position
// and a code, so the two are separable without guessing: a measured file is a line that starts at the
// filesystem root and carries no parenthesis.
const lines = output.split("\n").map((line) => line.trimEnd());
const measured = lines.filter((line) => line.startsWith("/") && !line.includes("("));
const errors = lines.filter((line) => /\((\d+),(\d+)\): (error|warning) TS\d+/.test(line));
const inScripts = measured.filter((file) => file.startsWith(scriptsDir));

console.log(`typecheck-scripts: measured ${measured.length} file(s), ${inScripts.length} under scripts/`);
for (const file of inScripts) console.log(`  ${file.slice(root.length + 1)}`);
for (const error of errors) console.log(error);

if (inScripts.length === 0) {
  console.error(
    "typecheck-scripts: the project compiled nothing from scripts/, so a green here would mean the config stopped matching rather than that the folder compiles.",
  );
  process.exit(1);
}
if (status !== 0) {
  console.error(`typecheck-scripts: ${errors.length} type error(s) under the project (tsc exit ${status})`);
  process.exit(1);
}
if (errors.length > 0) {
  console.error(`typecheck-scripts: ${errors.length} type error(s)`);
  process.exit(1);
}
