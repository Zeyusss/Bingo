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
//       (--config defaults to jest.unit.config.js, the config that covers tests/unit)
//                                      [--only <substring>] [--max-files N] [--max-cases N] [--json]
//
// Exit: 0 when every case it could address was compared and none depends on its file - the only code
// that means a clean sweep. 1 when a case's outcome depends on its file. 2 when the run produced no
// result at all: a jest that wrote no report or an unreadable one, or nothing compared.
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
const CONFIG = arg("--config", path.join(ROOT, "jest.unit.config.js"));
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

// A run that produced no report is not a run that found nothing. `run` used to read the report file
// unconditionally, so a jest that never wrote one - a `--config` that does not exist, a node below the
// pin, anything that dies before the report - killed the process with a raw `node:fs` ENOENT stack and
// exited 1, which is this file's code for "a case's outcome depends on its file". A crash reported as
// a finding is the same shape as a count reported as coverage: a result that is not one.
let noResult = null;
const run = (args) => {
  const out = path.join(os.tmpdir(), `leak-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  try {
    execFileSync(process.execPath, [JEST, "-c", CONFIG, ...args, "--json", `--outputFile=${out}`], {
      cwd: ROOT,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    // A red run exits non-zero; its report is still written, and that is what is read. A run that
    // wrote none is caught below rather than here.
  }
  let raw = null;
  try {
    raw = fs.readFileSync(out, "utf8");
  } catch {
    noResult = noResult ?? `jest wrote no report for \`${args.join(" ")}\` (config ${CONFIG})`;
    return null;
  } finally {
    try {
      fs.unlinkSync(out);
    } catch {
      // nothing to clean up
    }
  }
  try {
    return JSON.parse(raw);
  } catch {
    noResult = noResult ?? `jest wrote a report that is not JSON for \`${args.join(" ")}\``;
    return null;
  }
};

const statuses = (report) =>
  new Map(report.testResults.flatMap((suite) => suite.assertionResults.map((case_) => [case_.fullName, case_.status])));

const selected = files.slice(0, MAX_FILES);
const differing = [];
const filesWithNoCases = [];
// Three counts, because they are three different facts. `compared` used to be incremented before the
// lookup was judged, so it counted cases the instrument ADDRESSED rather than cases it compared - a
// targeted run that resolved nothing still reported work done - and the cap's drops shared the word
// "skipped" with them. A count that reads as coverage and is not is the failure this instrument
// exists to find in other people's specs, so it does not get to have one of its own.
let compared = 0;
// A case skipped in BOTH runs was inside `compared` and counted as work done, so a file whose every
// case is `it.skip` reported comparisons and exited 0 over a run that compared nothing. It is its own
// fact, and the refusal below is asked of the cases that actually ran.
let skippedInBoth = 0;
let unaddressable = 0;
let droppedByCap = 0;

for (const file of selected) {
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  const wholeReport = run([rel]);
  if (!wholeReport) break;
  const whole = statuses(wholeReport);
  const names = [...whole.keys()];
  // A file whose run yields no cases is not a clean file: it is a file this instrument could not
  // read, and a sweep that counted it as quiet would report a list that is short without saying so.
  if (names.length === 0) filesWithNoCases.push(rel);
  for (let index = 0; index < names.length; index += 1) {
    if (index >= MAX_CASES) {
      droppedByCap += 1;
      continue;
    }
    const name = names[index];
    const aloneReport = run([rel, "-t", `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`]);
    if (!aloneReport) break;
    const single = statuses(aloneReport).get(name);
    // Not compared, and not a skip: the targeted run came back with no case under that name, or with
    // it reported pending while the whole-file run ran it - jest answers an unmatched pattern that
    // way rather than with nothing. Both are facts about the instrument, not about the spec.
    if (!single || (single === "pending" && whole.get(name) !== "pending")) {
      unaddressable += 1;
      continue;
    }
    compared += 1;
    if (single === "pending" && whole.get(name) === "pending") {
      skippedInBoth += 1;
      continue;
    }
    if (single !== whole.get(name)) {
      differing.push({ file: rel, case: name, inFile: whole.get(name), alone: single });
    }
  }
}

const summary = {
  filesWithTheCombination: files.length,
  filesRead: selected.length,
  filesSkipped: files.length - selected.length,
  casesCompared: compared,
  casesSkippedInBoth: skippedInBoth,
  casesUnaddressable: unaddressable,
  casesDroppedByCap: droppedByCap,
  filesWithNoCases,
  differing,
};

if (JSON_OUT) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} else {
  console.log(
    `find-double-leaks: ${summary.filesWithTheCombination} file(s) use a shared reset with a queued or persistent double; ` +
      `read ${summary.filesRead}, skipped ${summary.filesSkipped} file(s); compared ${summary.casesCompared} case(s) ` +
      `(${summary.casesSkippedInBoth} skipped in both runs), ${summary.casesUnaddressable} unaddressable by name, ` +
      `${summary.casesDroppedByCap} dropped by --max-cases.`,
  );
  if (filesWithNoCases.length) {
    console.log(`  ${filesWithNoCases.length} file(s) yielded no cases at all, so nothing was compared for them:`);
    for (const file of filesWithNoCases) console.log(`    ${file}`);
  }
  for (const finding of summary.differing) {
    console.log(`  ${finding.file}  ${finding.case}\n    in file: ${finding.inFile}   alone: ${finding.alone}`);
  }
}

if (noResult) {
  console.error(`find-double-leaks: the run produced no result - ${noResult}.`);
  console.error(
    `find-double-leaks: compared ${compared} case(s), ${unaddressable} unaddressable by name, ` +
      `${droppedByCap} dropped by --max-cases, and stopped at the first run that wrote nothing.`,
  );
  process.exit(2);
}

// What the refusal is asked of: the cases that actually ran in both passes. A file whose every case is
// skipped compares nothing, whatever `compared` says.
const ranInBoth = compared - skippedInBoth;
if (ranInBoth === 0) {
  console.error(
    `find-double-leaks: no case ran in both passes, so this run says nothing about the tree - ` +
      `compared ${compared}, ${skippedInBoth} skipped in both runs, ${unaddressable} unaddressable by name, ` +
      `${droppedByCap} dropped by --max-cases.`,
  );
  process.exit(2);
}
process.exit(differing.length ? 1 : 0);
