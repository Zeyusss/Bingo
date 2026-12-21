#!/usr/bin/env node
// Read the evidence the apps type-check wrote, and make the absence a line in the merge view.
//
// The step it reads reports exit 3 as a `::notice::` and the compiling step then shows as skipped,
// so the required `typecheck` check reports success on a run that compiled nothing - four times in
// one evening, each landed. A notice lives in a log nobody opens. This reader is a program rather
// than a shell block in the workflow for one reason: a shell block can only be read, and a reader
// that cannot be run cannot be proved to red.
//
//     node scripts/typecheck-apps-evidence.js "$RUNNER_TEMP/apps-scope.json"
//
// What it accepts, and what it refuses:
//
//   measured, no-changed-path, no-importing-project   a named answer about a real diff; printed
//   selector-empty                                    a refusal - the harness asked for a
//                                                     measurement of an empty set, and a green
//                                                     there would say the compiler looked at
//                                                     something it was never given
//   a missing file, unreadable JSON, an unknown value  a refusal - nothing said what was measured
//
// Exit 0 when the evidence names one of the three allowed reasons, 1 otherwise.
const fs = require("node:fs");

const ALLOWED = ["measured", "no-changed-path", "no-importing-project"];

/** The reader's answer as a value, so a case can assert it rather than a process exit code. */
const readEvidence = (file) => {
  if (!file) return { ok: false, line: "no evidence file was named, so nothing here says what was measured" };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, line: `no evidence at ${file}: the scope step wrote nothing, so nothing here says what was measured` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, line: `the evidence at ${file} is not the JSON this reader writes` };
  }
  const reason = parsed?.reason;
  const apps = Array.isArray(parsed?.apps) ? parsed.apps : [];
  if (reason === "selector-empty") {
    return {
      ok: false,
      line: `the apps type-check was asked to measure an empty set against ${parsed?.base ?? "(no base)"}: an empty selector is a broken invocation, not a diff with nothing to check`,
    };
  }
  if (!ALLOWED.includes(reason)) {
    return { ok: false, line: `the apps type-check reported ${String(reason)}, which this job does not allow` };
  }
  return { ok: true, line: `apps type-check: ${reason}, ${apps.length} project(s)${apps.length > 0 ? `: ${apps.join(", ")}` : ""}` };
};

const main = (argv) => {
  const answer = readEvidence(argv[0]);
  if (answer.ok) {
    console.log(answer.line);
    return 0;
  }
  console.error(`::error title=The apps type-check::${answer.line}`);
  return 1;
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { readEvidence, ALLOWED };
