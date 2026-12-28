#!/usr/bin/env node
// Finds spec cases whose outcome depends on the cases before them.
//
// jest.clearAllMocks() clears the call log and keeps implementations and queued once-values, so a
// case that queues a `mockResolvedValueOnce` and does not consume it hands it to the next case in the
// file. The tell is an outcome that changes with what ran before it: green in the file and red alone,
// or the other way round. This runs each file whole, then each case alone, and reports the cases
// whose status differs.
//
// It is an instrument, not a gate. A gate over this combination would need an exception for every
// spec file that uses it - 282 at the head it was written against - and a gate that needs 282
// exceptions is a gate somebody disables. It prints a list; the list is the deliverable.
//
// Cost is one jest invocation per file plus one per case, so it is bounded on purpose: --max-files
// and --max-cases cap the run, and the summary always states what it read and what it skipped. A run
// that compared nothing refuses with exit 2 rather than reporting a clean sweep over no data.
//
//     node scripts/find-double-leaks.mjs [--config <jest config>] [--jest <jest binary>]
//                                      [--only <substring>] [--max-files N] [--max-cases N] [--json]
//
// Exit: 2 when it compared nothing, 1 when a case's outcome depends on its file, 0 when none does.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const UNIT = path.join(ROOT, "tests/unit");
const RESET = /jest\.(clearAllMocks|resetAllMocks)\s*\(/;
const QUEUE = /(mockResolvedValueOnce|mockImplementationOnce|mockReturnValueOnce|mockImplementation\()/;

const arg = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at > -1 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
};
const MAX_FILES = Number(arg("--max-files", "257"));
const MAX_CASES = Number(arg("--max-cases", "400"));
const CONFIG = arg("--config", path.join(ROOT, "jest.config.js"));
const JEST = arg("--jest", path.join(ROOT, "node_modules/.bin/jest"));
const ONLY = arg("--only", "");
const JSON_OUT = process.argv.includes("--json");

const files = fs
  .readdirSync(UNIT)
  .filter((name) => /\.(spec|test)\.(ts|tsx)$/.test(name))
  .map((name) => path.join(UNIT, name))
  .filter((file) => {
    const text = fs.readFileSync(file, "utf8");
    return RESET.test(text) && QUEUE.test(text);
  })
  .filter((file) => (ONLY ? file.includes(ONLY) : true))
  .sort();

const run = (args) => {
  const out = path.join(os.tmpdir(), `leak-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  try {
    execFileSync(process.execPath, [JEST, "-c", CONFIG, ...args, "--json", `--outputFile=${out}`], {
      cwd: ROOT,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    // A red run exits non-zero; its report is still written, and that is what is read.
  }
  const report = JSON.parse(fs.readFileSync(out, "utf8"));
  fs.unlinkSync(out);
  return report;
};

const statuses = (report) =>
  new Map(report.testResults.flatMap((suite) => suite.assertionResults.map((case_) => [case_.fullName, case_.status])));

const selected = files.slice(0, MAX_FILES);
const differing = [];
const filesWithNoCases = [];
let compared = 0;
let skipped = 0;

for (const file of selected) {
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  const whole = statuses(run([rel]));
  const names = [...whole.keys()];
  // A file whose run yields no cases is not a clean file: it is a file this instrument could not
  // read, and a sweep that counted it as quiet would report a list that is short without saying so.
  if (names.length === 0) filesWithNoCases.push(rel);
  for (const name of names.slice(0, MAX_CASES)) {
    const alone = statuses(run([rel, "-t", `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`]));
    const single = alone.get(name);
    compared += 1;
    if (!single) {
      skipped += 1;
      continue;
    }
    if (single !== whole.get(name)) {
      differing.push({ file: rel, case: name, inFile: whole.get(name), alone: single });
    }
  }
  skipped += Math.max(0, names.length - MAX_CASES);
}

const summary = {
  filesWithTheCombination: files.length,
  filesRead: selected.length,
  filesSkipped: files.length - selected.length,
  casesCompared: compared,
  casesSkipped: skipped,
  filesWithNoCases,
  differing,
};

if (JSON_OUT) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} else {
  console.log(
    `find-double-leaks: ${summary.filesWithTheCombination} file(s) use a shared reset with a queued or persistent double; ` +
      `read ${summary.filesRead}, skipped ${summary.filesSkipped} file(s); compared ${summary.casesCompared} case(s), ` +
      `skipped ${summary.casesSkipped}.`,
  );
  if (filesWithNoCases.length) {
    console.log(`  ${filesWithNoCases.length} file(s) yielded no cases at all, so nothing was compared for them:`);
    for (const file of filesWithNoCases) console.log(`    ${file}`);
  }
  for (const finding of summary.differing) {
    console.log(`  ${finding.file}  ${finding.case}\n    in file: ${finding.inFile}   alone: ${finding.alone}`);
  }
}

if (compared === 0) {
  console.error("find-double-leaks: compared no cases, so this run says nothing about the tree.");
  process.exit(2);
}
process.exit(differing.length ? 1 : 0);
