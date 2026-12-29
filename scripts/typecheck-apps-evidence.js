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
// It also reads the workflow's own account of what happened to that step, from
// APPS_SCOPE_OUTCOME and the outcomes of the steps before it, because a missing file has four
// causes and only one of them is "the step ran and wrote nothing". A step that was skipped because
// an earlier step failed used to be reported as one that ran and wrote nothing, which is a claim
// about a run that never started: on 27 December that sentence sent a reviewer after the wrong
// hypothesis while it was deciding whether to refuse a cut.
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

// The steps in front of the scope step, in the order they run. A step that fails skips the ones
// after it unless they carry `if: always()`, so the first of these to fail is the reason the scope
// step never ran. The workflow passes each outcome in, and this names the first failure rather than
// asking a reader to scroll up the job log.
const PRIOR_STEPS = [
  { env: "CHANGED_SPECS_OUTCOME", name: "the changed-specs check" },
  { env: "CHANGED_TESTS_OUTCOME", name: "the changed-tests type-check" },
  { env: "SCRIPTS_TYPECHECK_OUTCOME", name: "the scripts type-check" },
];

const firstPriorFailure = (env) =>
  PRIOR_STEPS.find((step) => ["failure", "cancelled"].includes(String(env[step.env] ?? "")));

/**
 * What a missing evidence file means, said as the thing that actually happened.
 *
 * Four causes, four sentences. The workflow knows which one it is: `steps.apps-scope.outcome` is
 * `skipped` when an earlier step failed and the scope step never started, `failure` when it ran and
 * died, `success` when it ran and wrote nothing. With no outcome at all - a person running the
 * script by hand - the line says only that nothing here says what was measured, because a reader
 * without the workflow's account cannot tell the three apart and must not guess.
 */
const missingFileLine = (file, context) => {
  const env = context.env ?? process.env;
  const outcome = String(context.stepOutcome ?? env.APPS_SCOPE_OUTCOME ?? "");
  if (outcome === "skipped" || outcome === "cancelled") {
    const prior = firstPriorFailure(env);
    const why = prior
      ? `${prior.name} failed earlier in this job`
      : "an earlier step in this job failed";
    return `no evidence at ${file}: the scope step never ran - ${why}, and the steps after it do not run by default - so nothing here says what was measured`;
  }
  if (outcome === "failure") {
    return `no evidence at ${file}: the scope step ran and failed before it wrote anything, so nothing here says what was measured`;
  }
  if (outcome === "success") {
    return `no evidence at ${file}: the scope step ran, reported success and wrote nothing, so nothing here says what was measured`;
  }
  return `no evidence at ${file}: nothing here says what was measured`;
};

/** The reader's answer as a value, so a case can assert it rather than a process exit code. */
const readEvidence = (file, context = {}) => {
  if (!file) return { ok: false, line: "no evidence file was named, so nothing here says what was measured" };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, line: missingFileLine(file, context) };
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

module.exports = { readEvidence, missingFileLine, ALLOWED, PRIOR_STEPS };
