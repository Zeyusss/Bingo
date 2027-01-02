// Reads an ESLint JSON report, prints the number of errors and warnings per rule,
// and exits 1 when there is any error. Warnings never fail the step, but their
// count per rule is printed every run so drift is visible.
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? "eslint-report.json";
let report;
try {
  report = JSON.parse(readFileSync(file, "utf8"));
} catch (e) {
  console.error(`lint: no usable report at ${file} (ESLint crashed?): ${e.message}`);
  process.exit(1);
}

// A report this small means the ignores swallowed the source tree, or ESLint
// found nothing to lint. The floor sits just under the real count on purpose: it
// has to fail when files disappear by accident, not only when an ignore swallows
// half the tree. At 560 it would have passed a config that dropped 600 files and
// still called the run clean - which is the shape of failure this whole file
// exists to catch, one level down.
//
// As of 5e889d96 the tree lints 1174 files. Lower this only when the tree has
// genuinely shrunk, and say why in the same commit; never lower it to turn a red
// run green, because that is exactly the case it is here to make loud.
const MIN_FILES = 1160;
if (report.length < MIN_FILES) {
  console.error(`lint: only ${report.length} files were linted (expected at least ${MIN_FILES}); check the ignores in eslint.config.mjs`);
  process.exit(1);
}

const counts = { 2: new Map(), 1: new Map() };
for (const f of report) {
  for (const m of f.messages) {
    const map = counts[m.severity];
    const rule = m.ruleId ?? "(parse error or directive)";
    map.set(rule, (map.get(rule) ?? 0) + 1);
  }
}

const print = (title, map) => {
  const total = [...map.values()].reduce((a, b) => a + b, 0);
  console.log(`\n${title}: ${total}`);
  for (const [rule, n] of [...map].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${rule}`);
};
print("Warnings by rule", counts[1]);
print("Errors by rule", counts[2]);

// Every error, by file and line, because a rule count is not an answer to "is this mine". The
// report json holds the path and nothing printed it: a lane reading a lint red from the job log could
// see one no-irregular-whitespace and had to scan the tree to find out whether its own cut was the
// one, and on #3304 that cost two lanes a round. Warnings stay as counts - there are many, they are
// advisory, and the per-rule totals are what makes drift visible - but an error is a place to go.
const errorSites = [];
for (const f of report) {
  for (const m of f.messages) {
    if (m.severity !== 2) continue;
    const where = `${f.filePath.replace(`${process.cwd()}/`, "")}:${m.line ?? 0}:${m.column ?? 0}`;
    errorSites.push(`${where}  ${m.ruleId ?? "(parse error or directive)"}  ${m.message ?? ""}`.trimEnd());
  }
}
if (errorSites.length > 0) {
  console.log(`\nErrors, by file and line: ${errorSites.length}`);
  for (const site of errorSites) console.log(`  ${site}`);
}

// The files with the most problems, to find where a jump comes from.
const perFile = report
  .map((f) => [f.filePath.replace(process.cwd() + "/", ""), f.messages.length])
  .filter(([, n]) => n > 0)
  .sort((a, b) => b[1] - a[1])
  .slice(0, 8);
console.log("\nFiles with the most problems:");
for (const [file, n] of perFile) console.log(`  ${String(n).padStart(5)}  ${file}`);
console.log(`Files linted: ${report.length}`);

const errors = [...counts[2].values()].reduce((a, b) => a + b, 0);
if (errors > 0) {
  console.error(`\nlint failed: ${errors} error(s)`);
  process.exit(1);
}
console.log("\nlint passed (warnings do not fail the step)");
