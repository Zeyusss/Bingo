#!/usr/bin/env node
// Every script in scripts/ is either wired into a CI step or declared, with a
// reason a reviewer can argue with.
//
// The failure this exists to stop is the one the guard audit found five times: a
// check whose only wire is a unit spec. Delete the spec and the check is gone
// with nothing going red, because nothing outside that file knew it was a guard.
// A register does not fix that by itself. A register that fails the build when a
// script is missing from it does.
//
// Fail closed, on purpose and without a --strict flag: an entry is required for
// every script, and a script that is neither wired nor declared is a finding, not
// a pass. That is the mistake this file is named after - "nothing here" standing
// in for "I did not look".
//
// The kinds:
//   guard    runs in CI by its own step. The step is named here and the checker
//            holds the two together: the step has to exist and has to run this
//            script.
//   guard    with a `job` instead of a `step`: the gate is workflow steps rather
//            than one command (the type-check gate is 14 tsc runs plus three
//            assertions each). The job and the step it names must exist.
//   manual   a documented gate a person runs at a stated moment. It needs the
//            document that says so, and that document has to name the script.
//   tool     a one-off, a backfill or a measurement. Nothing to enforce.
//   library  imported by another script or its spec, not runnable alone.
//
//     node scripts/check-guard-manifest.js [--json]
//
// Exit: 1 on any finding, 0 when every script is accounted for. Unlike
// count-guard-check this one has no advisory mode: a register with holes is the
// defect, and a hole that prints and exits 0 is the thing being fixed.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SELF = "check-guard-manifest.js";
const MIN_WHY = 20;
const KINDS = new Set(["guard", "manual", "tool", "library"]);

function scriptFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(js|mjs)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

// The steps of a workflow, as the block of text each one owns. `- name:` starts
// one; any other list item at the same indent ends it, which keeps a nameless
// `- run:` from being swallowed into the step above.
function ciSteps(text) {
  const steps = [];
  let current = null;
  for (const line of text.split("\n")) {
    const named = /^ {6}- name:\s*(.+?)\s*$/.exec(line);
    if (named) {
      if (current) steps.push(current);
      current = { name: named[1], body: [] };
      continue;
    }
    if (/^ {6}- /.test(line)) {
      if (current) steps.push(current);
      current = null;
      continue;
    }
    if (current) current.body.push(line);
  }
  if (current) steps.push(current);
  return steps.map((step) => ({ name: step.name, body: step.body.join("\n") }));
}

function ciJobs(text) {
  const jobs = new Set();
  for (const line of text.split("\n")) {
    const job = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(line);
    if (job) jobs.add(job[1]);
  }
  return jobs;
}

// Every `node scripts/<file>` the workflow runs, with the line it sits on, so a
// step that runs a script nobody registered is caught from the other side too.
function ciScriptRuns(text) {
  const runs = [];
  text.split("\n").forEach((line, index) => {
    const match = /node\s+(scripts\/[\w./-]+)/g;
    let hit;
    while ((hit = match.exec(line))) runs.push({ script: path.basename(hit[1]), line: index + 1 });
  });
  return runs;
}

function audit({ rootDir = ROOT, manifest, ciText } = {}) {
  const scriptsDir = path.join(rootDir, "scripts");
  const manifestPath = path.join(scriptsDir, "guard-manifest.json");
  const ciPath = path.join(rootDir, ".github/workflows/ci.yml");
  const entries = manifest ?? JSON.parse(fs.readFileSync(manifestPath, "utf8")).scripts;
  const ci = ciText ?? fs.readFileSync(ciPath, "utf8");
  const onDisk = scriptFiles(scriptsDir);
  const steps = ciSteps(ci);
  const jobs = ciJobs(ci);
  const findings = [];

  const add = (code, script, detail) => findings.push({ code, script, detail });

  for (const script of onDisk) {
    if (!entries[script]) add("UNLISTED", script, "no entry in scripts/guard-manifest.json: wire it into ci.yml or declare why not");
  }
  for (const script of Object.keys(entries)) {
    if (!onDisk.includes(script)) add("DEAD_ENTRY", script, "the manifest names a script that is not in scripts/ any more");
  }

  for (const [script, entry] of Object.entries(entries)) {
    if (!KINDS.has(entry.kind)) {
      add("UNKNOWN_KIND", script, `kind "${entry.kind}" is not one of ${[...KINDS].join(", ")}`);
      continue;
    }
    if (entry.kind === "guard") {
      // The inline gate names a job and the step inside it, because the gate is
      // workflow steps rather than one command. Everything else names a step and
      // the step has to run this script.
      if (entry.job) {
        if (!jobs.has(entry.job)) add("UNWIRED_GUARD", script, `no ci.yml job is named "${entry.job}"`);
        if (!entry.step || !steps.some((candidate) => candidate.name === entry.step)) {
          add("UNWIRED_GUARD", script, `the job "${entry.job}" names no ci.yml step "${entry.step ?? ""}"`);
        }
      } else if (entry.step) {
        const step = steps.find((candidate) => candidate.name === entry.step);
        if (!step) add("UNWIRED_GUARD", script, `no ci.yml step is named "${entry.step}"`);
        else if (!step.body.includes(`scripts/${script}`)) add("UNWIRED_GUARD", script, `the step "${entry.step}" does not run scripts/${script}`);
      } else {
        add("UNWIRED_GUARD", script, "a guard needs the ci.yml step (or job and step) that runs it");
      }
      // A gate's presence is not coverage. The type-check job is the case that
      // makes this worth requiring: it compiles 14 projects and not one spec
      // file, and a reader who takes the green suite as evidence about types has
      // been misled by the absence of a sentence, not by a wrong check.
      if (!entry.covers || entry.covers.length < MIN_WHY) add("MISSING_SCOPE", script, "a guard says what it covers");
      if (!entry.doesNotCover || entry.doesNotCover.length < MIN_WHY) add("MISSING_SCOPE", script, "a guard says what it does not cover");
      continue;
    }
    if (entry.kind === "manual") {
      if (!entry.why || entry.why.length < MIN_WHY) add("MISSING_REASON", script, "a manual gate needs a reason a reviewer can argue with");
      if (!entry.documented) {
        add("UNDOCUMENTED_MANUAL", script, "a manual gate needs the document that says when to run it");
      } else {
        const doc = path.join(rootDir, entry.documented);
        const text = fs.existsSync(doc) ? fs.readFileSync(doc, "utf8") : null;
        if (text === null) add("UNDOCUMENTED_MANUAL", script, `${entry.documented} does not exist`);
        else if (!text.includes(script)) add("UNDOCUMENTED_MANUAL", script, `${entry.documented} never names ${script}`);
      }
      continue;
    }
    if (!entry.why || entry.why.length < MIN_WHY) add("MISSING_REASON", script, `a ${entry.kind} needs a reason, not silence`);
  }

  for (const run of ciScriptRuns(ci)) {
    if (!onDisk.includes(run.script)) add("BROKEN_STEP", run.script, `ci.yml:${run.line} runs a script that is not in scripts/`);
    else if (!entries[run.script]) add("UNLISTED_RUN", run.script, `ci.yml:${run.line} runs it and the manifest does not mention it`);
    else if (entries[run.script].kind !== "guard") add("UNLISTED_RUN", run.script, `ci.yml:${run.line} runs it but the manifest calls it a ${entries[run.script].kind}`);
  }

  // The checker is a guard like any other. If its own entry disappears, the
  // register has stopped being read and everything above becomes decoration.
  const self = entries[SELF];
  if (!self || self.kind !== "guard" || !self.step) add("SELF_UNWIRED", SELF, "the manifest checker must be a wired guard itself");
  else if (!steps.some((step) => step.name === self.step && step.body.includes(`scripts/${SELF}`))) {
    add("SELF_UNWIRED", SELF, `no ci.yml step named "${self.step}" runs it`);
  }

  return {
    scripts: onDisk.length,
    guards: Object.values(entries).filter((entry) => entry.kind === "guard").length,
    manual: Object.values(entries).filter((entry) => entry.kind === "manual").length,
    findings,
  };
}

function report(result, { json = false } = {}) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result.findings.length === 0 ? 0 : 1;
  }
  console.log(
    `guard manifest: ${result.scripts} script(s), ${result.guards} wired guard(s), ${result.manual} declared manual`,
  );
  if (result.findings.length === 0) {
    console.log("ok");
    return 0;
  }
  console.log(`\n${result.findings.length} finding(s):`);
  for (const finding of result.findings) console.log(`  ${finding.code}  ${finding.script}  ${finding.detail}`);
  return 1;
}

if (require.main === module) process.exit(report(audit(), { json: process.argv.includes("--json") }));

module.exports = { audit, report, ciSteps, ciJobs, ciScriptRuns, scriptFiles };
