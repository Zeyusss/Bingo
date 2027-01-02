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
//   guard    with a `job` as well as a `step`: the gate is a job's several steps
//            rather than one command. The job must exist, the step must exist, and
//            the step must run this script - the same three claims the step-only
//            shape makes, with the job name on top.
//   manual   a documented gate a person runs at a stated moment. It needs the
//            document that says so, and that document has to name the script.
//   tool     a one-off, a backfill or a measurement. Nothing to enforce.
//   library  imported by another script or its spec, not runnable alone.
//
//     node scripts/check-guard-manifest.js [--json]
//
// `--json` is the only option it implements, and anything else on the command line is refused by
// name rather than ignored. `--strict` reached `docs/gates-before-a-cut.md` and this script accepted
// it for as long as nobody checked: a reader followed the document, got "ok", and learned nothing,
// because the flag they typed was never read. A tool that refuses what it does not do fails the
// first person who types it, and the document gets fixed instead of being copied.
//
// Exit: 1 on any finding, 0 when every script is accounted for. Unlike
// count-guard-check this one has no advisory mode: a register with holes is the
// defect, and a hole that prints and exits 0 is the thing being fixed.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SELF = "check-guard-manifest.js";
const MIN_WHY = 20;

// How a document shows a command: a runtime named before the script. `node scripts/x.mjs`,
// `npx ts-node scripts/x.ts`, `DATABASE_URL=... node scripts/x.mjs` all carry one before the name;
// a sentence that mentions `scripts/x.mjs` while describing what it does does not.
const RUNNER = /\b(?:node|npx|ts-node|tsx|bun|deno)\b/;
const KINDS = new Set(["guard", "manual", "tool", "library", "smoke"]);

// Every script the register can see, keyed the way the manifest keys it: the bare
// name at the top level, and `<dir>/<name>` one level down.
//
// Two populations used to be invisible here, and both were invisible by construction
// rather than by omission. `.ts` was not in the filter, so the four TypeScript entry
// points had no entry and could not have one - a `.ts` name in the manifest came back
// DEAD_ENTRY for a file that was right there. And the walk read only the top level, so
// the ten helpers under scripts/lib/ were outside the register entirely, `.js` and `.ts`
// alike, which is why the `library` kind was declared six times at the top level and not
// once where the libraries actually live.
//
// One level, deliberately: a second level is not walked and its files would be as
// invisible as these were, so a directory deeper than lib/ needs this function changed
// rather than a convention written down.
function scriptFiles(dir) {
  const files = [];
  const collect = (base, prefix) => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (entry.isFile() && /\.(js|mjs|ts)$/.test(entry.name)) files.push(prefix + entry.name);
    }
  };
  collect(dir, "");
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) collect(path.join(dir, entry.name), `${entry.name}/`);
  }
  return files.sort();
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

// Whether a step's body RUNS a script, rather than merely naming it.
//
// The register's claim is "CI runs this script", and for two days the instrument behind that claim
// was `body.includes("scripts/<name>")`: a step whose run block was `echo "run scripts/x.js"`, or
// one that named the script in a comment, satisfied it while nothing executed anything. Measured on
// this tree before the fix: replacing the self-check's own `run:` line with that echo left the audit
// at 0 findings, so the checker could not tell a wired guard from a sentence about one.
//
// The rule here reads command positions, not text. A body is split into lines; a line whose first
// non-space character is `#` is a comment and is skipped; each line loses its `run:` key, and what
// is left is split at `&&`, `||`, `;` and `|` into segments. A segment runs the script when the
// script's path appears in it as a whole token AND the segment's first token is a runner (`node`,
// `npx`, `ts-node`, `npm`, `yarn`, `pnpm`, `bash`, `sh`) or is the path itself. A quoted mention
// inside an `echo` argument is therefore not a command, and a comment is not a command.
//
// What this still cannot see, written down rather than left to be discovered: a script run through
// a package.json alias (`npm run guard:manifest`) names no path here; a wrapper script that calls
// it is one level away; a path composed from a variable, a glob or a `${{ }}` expression is not a
// token; `find -exec`/`xargs` forms put the path after a token that is not a runner; a runner named
// by absolute path (`/usr/local/bin/node`) is not one of the tokens in `runners`; and a prefix
// command (`env`, `sudo`, `time`) puts a wrapper where the runner would be.
//
// The last two are the boundary stated rather than hidden: a step that reaches the script through an
// absolute-path runner or a prefix command is reported as not running it, so the step reds and the
// fix is to write the command plainly. That is a loud wrong answer rather than a silent pass, and
// the six forms above are listed here so a reader of the guard learns the boundary from the guard
// rather than from a red build.
function runsScript(body, script) {
  const needle = `scripts/${script}`;
  const runners = /^(node|npx|ts-node|npm|yarn|pnpm|bash|sh)$/;
  const unquote = (token) => token.replace(/^["']|["']$/g, "");
  // The same guard can be written two ways: `scripts/x.js` and `./scripts/x.js`. A step that runs the
  // second is running the first, so the leading `./` comes off before anything is compared. Without
  // this a wired step reds on the spelling of its path, which is the over-strict failure mode this
  // function refuses everywhere else.
  const normalise = (token) => unquote(token).replace(/^\.\//, "");
  for (const raw of String(body).split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const line = trimmed.replace(/^(-\s*)?run:\s*/, "");
    if (line === "|" || line === ">" || line === "") continue;
    for (const segment of line.split(/&&|\|\||;|\|/)) {
      let tokens = segment.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      // A leading `VAR=value` is an environment assignment, not the command: the deploy-env step
      // runs `COOKIE_SAME_SITE=lax REFRESH_TOKEN_SECRET=ci-placeholder node scripts/...`, and a rule
      // that took the first token as the command would red a guard that genuinely runs. Over-strict
      // is the failure mode this register exists to avoid, so the assignments are skipped rather
      // than the step refused.
      while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
      if (tokens.length === 0) continue;
      const command = normalise(tokens[0]);
      if (!runners.test(command) && command !== needle) continue;
      if (tokens.some((token) => normalise(token) === needle)) return true;
    }
  }
  return false;
}

// The same steps, grouped by the job that owns them. `ciSteps` answers "does this workflow have a
// step with this name", which is the right question for a step a workflow runs and the wrong one for
// a manifest entry that also names a job: the entry's claim is containment, and a flat list cannot
// tell a step in the named job from a step in any other. Every step here keeps the job it was found
// under, so a lookup can be scoped and a miss can say where the step actually lives.
function ciStepsByJob(text) {
  const jobs = new Map();
  let job = null;
  let current = null;
  const push = () => {
    if (!current) return;
    // A step before the first job has no owner: `ciSteps` still sees it, and this does not, because
    // an unowned step cannot satisfy an entry that names a job.
    if (job) jobs.get(job).push(current);
    current = null;
  };
  for (const line of text.split("\n")) {
    const jobLine = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(line);
    if (jobLine) {
      push();
      job = jobLine[1];
      if (!jobs.has(job)) jobs.set(job, []);
      continue;
    }
    const named = /^ {6}- name:\s*(.+?)\s*$/.exec(line);
    if (named) {
      push();
      current = { name: named[1], body: [] };
      continue;
    }
    if (/^ {6}- /.test(line)) {
      push();
      continue;
    }
    if (current) current.body.push(line);
  }
  push();
  const grouped = new Map();
  for (const [name, steps] of jobs) {
    grouped.set(name, steps.map((step) => ({ name: step.name, body: step.body.join("\n") })));
  }
  return grouped;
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
    // Keyed the way the manifest keys it - the path relative to scripts/ - and not by
    // basename. With basename, a step running `node scripts/lib/db-name.mjs` asked the register
    // for `db-name.mjs`, found nothing and reported BROKEN_STEP "runs a script that is not in
    // scripts/" about a file that is there: the same false sentence this walk was widened to
    // stop, arriving from the run side instead of the directory side. One key for both
    // directions is also what keeps them from drifting apart again.
    while ((hit = match.exec(line))) runs.push({ script: hit[1].replace(/^scripts\//, ""), line: index + 1 });
  });
  return runs;
}

// Every `pinned:` in the e2e runner, as { file, row }. The third state in tests/e2e/flows.mjs is
// a place to park a check - mark it pinned and the run stays green while the behaviour it
// describes is unenforced - so each one is registered by name in this manifest, with the row it is
// pinned to, and this function is how the register and the calls are held together. A narrow
// regex over the call's own text rather than a parser: it fails closed (an unregistered `pinned:`
// is a finding) and the shape it reads is the shape the runner documents.
function e2ePinnedUsages(rootDir) {
  const dir = path.join(rootDir, "tests/e2e");
  const usages = [];
  if (!fs.existsSync(dir)) return usages;
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith(".mjs")).sort()) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    for (const match of text.matchAll(/pinned:\s*"([^"]*)"/g)) usages.push({ file: `tests/e2e/${name}`, row: match[1] });
  }
  return usages;
}

function audit({ rootDir = ROOT, manifest, ciText } = {}) {
  const scriptsDir = path.join(rootDir, "scripts");
  const manifestPath = path.join(scriptsDir, "guard-manifest.json");
  const ciPath = path.join(rootDir, ".github/workflows/ci.yml");
  const manifestBody = manifest ? { scripts: manifest, pinnedChecks: {} } : JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entries = manifestBody.scripts;
  const pinnedChecks = manifestBody.pinnedChecks ?? {};
  const ci = ciText ?? fs.readFileSync(ciPath, "utf8");
  // A `smoke` entry names a workflow other than ci.yml and the step inside it, because a check
  // that runs in an e2e flow is neither wired into the build nor manual: `guard` reads ci.yml and
  // only ci.yml, so using it here would red UNWIRED_GUARD on a script that does run, and `manual`
  // would say no machine runs it when one does. The kind is only worth having if its name is
  // compared against the file it claims - a label nobody checks is the family this register exists
  // to close - so the workflow and the step are both read, and a step that does not run this script
  // is the same finding as UNWIRED_GUARD is for ci.yml.
  const workflowText = (name) => {
    if (!name) return null;
    const file = path.join(rootDir, ".github/workflows", name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  const smokeWorkflows = (entry) =>
    Array.isArray(entry.workflow) ? entry.workflow : entry.workflow ? [entry.workflow] : [];

  // Every workflow file, so a manual entry's "no machine runs this" is compared against all of them.
  const workflowsDir = path.join(rootDir, ".github/workflows");
  const workflowNames = fs.existsSync(workflowsDir)
    ? fs.readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort()
    : [];

  const onDisk = scriptFiles(scriptsDir);
  const steps = ciSteps(ci);
  const stepsByJob = ciStepsByJob(ci);
  const jobs = ciJobs(ci);
  const findings = [];

  const add = (code, script, detail) => findings.push({ code, script, detail });

  for (const script of onDisk) {
    if (!entries[script]) {
      // The message offers the kinds that exist, and it offers the one the path points at first. A
      // file under scripts/lib is code other scripts use: telling its author to "wire it into ci.yml
      // or declare why not" leaves out the answer that fits, so the reader picks one of the two and
      // `manual` is the one that looks like "declare why not" - which is how a module with a CLI came
      // to be declared a step a person runs at a moment no document has.
      add(
        "UNLISTED",
        script,
        script.startsWith("lib/")
          ? "no entry in scripts/guard-manifest.json: a file under scripts/lib is code other scripts use, so declare it a library - or, if a workflow runs it, name that workflow as smoke"
          : "no entry in scripts/guard-manifest.json: wire it into ci.yml as a guard, name the workflow that runs it as smoke, document the moment a person runs it as manual, or declare it a library or tool with the reason why not",
      );
    }
  }
  for (const script of Object.keys(entries)) {
    if (!onDisk.includes(script)) add("DEAD_ENTRY", script, "the manifest names a script that is not in scripts/ any more");
  }

  for (const [script, entry] of Object.entries(entries)) {
    if (!KINDS.has(entry.kind)) {
      add("UNKNOWN_KIND", script, `kind "${entry.kind}" is not one of ${[...KINDS].join(", ")}`);
      continue;
    }
    if (entry.kind === "smoke") {
      const workflows = smokeWorkflows(entry);
      if (workflows.length === 0) add("UNWIRED_SMOKE", script, "a smoke entry names the workflow (or workflows) it runs in");
      if (!entry.step) add("UNWIRED_SMOKE", script, "a smoke entry names the workflow step that runs it");
      for (const name of workflows) {
        const text = workflowText(name);
        if (text === null) {
          add("UNWIRED_SMOKE", script, `no workflow file .github/workflows/${name}`);
          continue;
        }
        const workflowSteps = ciSteps(text);
        const step = entry.step ? workflowSteps.find((candidate) => candidate.name === entry.step) : null;
        if (entry.step && !step) add("UNWIRED_SMOKE", script, `no ${name} step is named "${entry.step}"`);
        else if (step && !runsScript(step.body, script)) {
          add("UNWIRED_SMOKE", script, `the ${name} step "${entry.step}" does not run scripts/${script}`);
        }
      }
    }
    if (entry.kind === "guard") {
      // The inline gate names a job and the step inside it, because the gate is
      // workflow steps rather than one command. Everything else names a step and
      // the step has to run this script.
      // One path for both shapes, because the `job` is an additional claim - that the gate is a
      // job's several steps rather than one command - and not an alternative route around the
      // check the other shape gets. It was a route for a year: the job branch verified that the
      // job exists and that some step carries that name, and never that the step runs THIS script,
      // because the body test sat in the `else if` branch. An entry naming a job and a step that
      // runs something else passed the gate that exists to hold the two together, and the one entry
      // that uses the shape - typecheck.js - was passing it while claiming a CI step that does not
      // run it. Both branches are now one, and the job name is a check on top.
      if (!entry.step) {
        add("UNWIRED_GUARD", script, "a guard needs the ci.yml step (or job and step) that runs it");
      } else {
        if (entry.job && !jobs.has(entry.job)) add("UNWIRED_GUARD", script, `no ci.yml job is named "${entry.job}"`);
        // Scoped to the named job when there is one. The flat list is what the job claim was
        // checked against for a year: an entry naming `typecheck` and a step living in `unit` was
        // found, and passed, because the lookup never asked which job the step belonged to.
        const jobSteps = entry.job ? stepsByJob.get(entry.job) ?? [] : null;
        const step = jobSteps ? jobSteps.find((candidate) => candidate.name === entry.step) : steps.find((candidate) => candidate.name === entry.step);
        // Where the step actually lives, so a refusal says "found in the wrong job" rather than
        // "not found" - the same sentence being wrong one level out.
        const otherJobs = entry.job
          ? [...stepsByJob.entries()].filter(([name, list]) => name !== entry.job && list.some((candidate) => candidate.name === entry.step)).map(([name]) => name)
          : [];
        if (!step) {
          add(
            "UNWIRED_GUARD",
            script,
            entry.job
              ? otherJobs.length
                ? `the job "${entry.job}" names no ci.yml step "${entry.step}"; that step lives in job "${otherJobs[0]}"`
                : `the job "${entry.job}" names no ci.yml step "${entry.step}"`
              : `no ci.yml step is named "${entry.step}"`,
          );
        } else if (!runsScript(step.body, script)) {
          add("UNWIRED_GUARD", script, `the step "${entry.step}" does not run scripts/${script}`);
        }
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
      // A manual entry says no machine runs this. Nothing compared that claim against the workflows
      // until now, and two entries sat here as manual while e2e.yml and ui-e2e.yml ran them before
      // every spec: a reader sent to DEPLOY.md for a gate that had already run twice per pull request.
      //
      // Every workflow except ci.yml. ci.yml is deliberately excluded, because it already has its own
      // finding for this and it gives the other instruction: a manual entry ci.yml runs is reported by
      // UNLISTED_RUN as "the manifest calls it a manual", whose fix is `guard` - and that is the right
      // kind there, since a ci.yml step is what a guard is. Reporting it here as well would hand a
      // reader two findings and two instructions for one script, one of them wrong, with nothing red
      // to say which. The two findings are disjoint on purpose: ci.yml -> guard, any other workflow ->
      // smoke, and no cell where both speak.
      if (workflowNames.length === 0) {
        add("MANUAL_BUT_RUN", script, "no workflow files were readable, so this cannot tell whether a machine runs it");
      }
      for (const name of workflowNames.filter((candidate) => candidate !== "ci.yml")) {
        const text = workflowText(name);
        if (text && runsScript(text, script)) {
          add("MANUAL_BUT_RUN", script, `declared manual, but .github/workflows/${name} runs it: declare it smoke`);
        }
      }
      if (!entry.why || entry.why.length < MIN_WHY) add("MISSING_REASON", script, "a manual gate needs a reason a reviewer can argue with");
      if (!entry.documented) {
        add("UNDOCUMENTED_MANUAL", script, "a manual gate needs the document that says when to run it");
      } else {
        const doc = path.join(rootDir, entry.documented);
        const text = fs.existsSync(doc) ? fs.readFileSync(doc, "utf8") : null;
        if (text === null) add("UNDOCUMENTED_MANUAL", script, `${entry.documented} does not exist`);
        else if (!text.includes(script)) add("UNDOCUMENTED_MANUAL", script, `${entry.documented} never names ${script}`);
        else {
          // The name is not the moment. A document that mentions a script while describing what it
          // does satisfies a name check and still leaves a reader with no command to run - the gate
          // promised "the document that says when to run it" and held only that the string occurs.
          // One line has to both name it and show a runtime before the name, which is what a step
          // looks like; the prose that names it without one is what this now refuses to count.
          const lines = text.split("\n");
          const carriesCommand = (line) => {
            const at = line.indexOf(script);
            return at !== -1 && RUNNER.test(line.slice(0, at));
          };
          // A command anywhere in the document is not the moment either. The check above refuses a
          // name with no command; a command in a prose aside - a note in the introduction, a
          // paragraph in a troubleshooting section - still passed, and a reader following the
          // checklist met a sentence about the script rather than a step that runs it. So the line
          // has to sit inside a numbered step: a numbered heading (`## 2d. ...`) or a numbered list
          // item (`8. ...`), whichever is nearer above it. A plain heading between the step and the
          // line means the line is prose under a section, not part of a step.
          const inNumberedStep = (index) => {
            if (/^\s*\d+[a-z]?\.\s/.test(lines[index])) return true;
            for (let at = index - 1; at >= 0; at -= 1) {
              const line = lines[at];
              if (/^\s*\d+[a-z]?\.\s/.test(line)) return true;
              if (/^#{1,6}\s/.test(line)) return /^#{1,6}\s+\d/.test(line);
            }
            return false;
          };
          const commandLine = lines.findIndex(carriesCommand);
          // Whether the moment has to be a STEP is a claim about the document, and the entry makes
          // it: `documentedAs: "step"` says this document is a checklist a person follows in order,
          // so the command must sit in one of its numbered steps rather than in an aside. Without
          // it the rule is what it always was - a line that names the script and shows a runtime -
          // because a reference note states its moment in prose and has no steps to sit in, and
          // demanding one there would force an edit nobody needs to satisfy a rule written for a
          // checklist. Guessing the document's kind from its shape was tried and was wrong in both
          // directions: it passed a checklist whose command sat in the introduction, and it red two
          // reference documents that number steps for other reasons.
          // A value this does not know falls back to the line rule, which is fail-open: a typo
          // would quietly buy the weaker check. So the declaration is validated rather than read
          // for equality alone.
          if (entry.documentedAs !== undefined && entry.documentedAs !== "step") {
            add("UNKNOWN_DOCUMENTED_AS", script, `documentedAs "${entry.documentedAs}" is not "step"`);
          }
          const wantsStep = entry.documentedAs === "step";
          if (commandLine === -1) {
            add("UNDOCUMENTED_INVOCATION", script, `${entry.documented} names it but no line shows how to run it`);
          } else if (wantsStep && !lines.some((line, index) => carriesCommand(line) && inNumberedStep(index))) {
            add(
              "UNDOCUMENTED_STEP",
              script,
              `${entry.documented} is declared a step document, but the command sits outside every numbered step`,
            );
          }
        }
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

  // The visibility line in the job that runs the unit suite. Every step from the suite down to the
  // line names itself there with what happened to it, because a red at the suite or at lint skips
  // every step after it and a skipped guard reads exactly like a passed one in the job's own list.
  // The line is a register like any other, so it is held to the steps it names in both directions: a
  // step in that range with no `id` is a guard whose skip nobody will see, and a `report` line naming
  // an id that no longer exists is a claim about a run that did not happen.
  //
  // The job is found by the step it anchors to rather than by the job's name: the arm is about the
  // order behind the unit suite, and a job called `main` that runs no suite has no order to report on.
  // A tree that has lost the step still reds, with NO_UNIT_STEP, which is the finding that matters
  // more than the line.
  // Which job anchors is a fact about the workflow, not something this check may settle by taking the
  // first one it meets. The claim is "the job that runs the unit suite reports which steps ran"; a
  // second job carrying a `Unit suite` step makes that claim ambiguous, and a checker that picked one
  // would report on a job it chose rather than the one the workflow has - measured by the money lane
  // with a decoy that carried both a `Unit suite` step and a `Which steps ran` line ahead of the real
  // job: the check printed ok while the real job was never read.
  const anchored = [...stepsByJob.entries()].filter(([, jobSteps]) => jobSteps.some((step) => step.name === "Unit suite"));
  const unitJob = anchored.length === 1 ? anchored[0] : null;
  const mainSteps = unitJob ? unitJob[1] : [];
  const unitAt = mainSteps.findIndex((step) => step.name === "Unit suite");
  const visAt = mainSteps.findIndex((step) => step.name === "Which steps ran");
  if (anchored.length > 1) {
    add(
      "AMBIGUOUS_UNIT_JOB",
      "ci.yml",
      `${anchored.length} jobs carry a "Unit suite" step (${anchored.map(([name]) => `"${name}"`).join(", ")}), so there is no single job whose order behind the suite this check can read - the visibility line is a claim about one job and the workflow now has more than one candidate`,
    );
  } else if (unitAt === -1) add("NO_UNIT_STEP", "ci.yml", "no job in ci.yml has a \"Unit suite\" step, so the visibility line has nothing to anchor to");
  else if (visAt === -1) add("NO_VISIBILITY_STEP", "ci.yml", "the job that runs the unit suite has no \"Which steps ran\" step, so a skipped guard reads as a passed one");
  else if (visAt < unitAt) add("NO_VISIBILITY_STEP", "ci.yml", "\"Which steps ran\" sits before the unit suite, so it reports on nothing");
  else {
    const watched = mainSteps.slice(unitAt, visAt);
    const ids = watched.map((step) => (/^ {8}id:\s*(\S+)\s*$/m.exec(String(step.body)) ?? [])[1]);
    watched.forEach((step, at) => {
      if (!ids[at]) add("UNNAMED_STEP", "ci.yml", `${step.name} sits in that job after the unit suite and has no id, so the visibility line cannot say whether it ran`);
    });
    const reported = [...String(mainSteps[visAt].body).matchAll(/steps\.([A-Za-z0-9_-]+)\.outcome/g)].map((m) => m[1]);
    const named = ids.filter(Boolean);
    if (reported.join(",") !== named.join(",")) {
      add(
        "VISIBILITY_DRIFT",
        "ci.yml",
        `"Which steps ran" names ${reported.length} step(s) and the run has ${named.length} between the unit suite and the line; they must be the same ids in the same order`,
      );
    }
  }

  // The checker is a guard like any other. If its own entry disappears, the
  // register has stopped being read and everything above becomes decoration.
  const self = entries[SELF];
  if (!self || self.kind !== "guard" || !self.step) add("SELF_UNWIRED", SELF, "the manifest checker must be a wired guard itself");
  else if (!steps.some((step) => step.name === self.step && runsScript(step.body, SELF))) {
    add("SELF_UNWIRED", SELF, `no ci.yml step named "${self.step}" runs it`);
  }

  // The pinned checks. Registered by name, held to the file and the row they name, so a new pin is
  // a deliberate entry in this file rather than a word added to one call.
  const usages = e2ePinnedUsages(rootDir);
  for (const usage of usages) {
    const registered = Object.values(pinnedChecks).some((entry) => entry.file === usage.file && entry.rowAsWritten === usage.row);
    if (!registered) add("UNREGISTERED_PIN", usage.file, `a check is pinned to "${usage.row}" and this manifest does not register it`);
  }
  for (const [name, entry] of Object.entries(pinnedChecks)) {
    if (!entry.file) {
      add("PIN_WITHOUT_FILE", name, "a pinned check names the file it lives in");
      continue;
    }
    const full = path.join(rootDir, entry.file);
    const text = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
    if (text === null) {
      add("PIN_WITHOUT_FILE", name, `${entry.file} does not exist`);
      continue;
    }
    if (!text.includes(name)) add("MISSING_CHECK", name, `${entry.file} has no check by that name any more`);
    // rowAsWritten is compared to the call's own text, and only to that. It is not a reference to
    // the register of rows, which lives outside this repository - so this finding means the two
    // copies drifted, and a reader must not take it as proof the row exists.
    if (!entry.rowAsWritten || !text.includes(`pinned: "${entry.rowAsWritten}"`)) {
      add("ROW_TEXT_MISMATCH", name, `${entry.file} no longer pins to "${entry.rowAsWritten ?? ""}" as written here; this compares the call's text, not the register`);
    }
    if (!entry.why || entry.why.length < MIN_WHY) add("MISSING_REASON", name, "a pinned check says why it is pinned");
  }

  return {
    scripts: onDisk.length,
    guards: Object.values(entries).filter((entry) => entry.kind === "guard").length,
    manual: Object.values(entries).filter((entry) => entry.kind === "manual").length,
    pinned: Object.keys(pinnedChecks).length,
    findings,
  };
}

function report(result, { json = false } = {}) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result.findings.length === 0 ? 0 : 1;
  }
  console.log(
    `guard manifest: ${result.scripts} script(s), ${result.guards} wired guard(s), ${result.manual} declared manual, ${result.pinned ?? 0} pinned check(s)`,
  );
  if (result.findings.length === 0) {
    console.log("ok");
    return 0;
  }
  console.log(`\n${result.findings.length} finding(s):`);
  for (const finding of result.findings) console.log(`  ${finding.code}  ${finding.script}  ${finding.detail}`);
  return 1;
}

/** The options this script implements. Anything else on the command line is a refusal, not a no-op. */
const KNOWN_OPTIONS = ["--json"];

function parseOptions(argv) {
  const unknown = argv.filter((arg) => arg.startsWith("-") && !KNOWN_OPTIONS.includes(arg));
  if (unknown.length > 0) {
    console.error(
      `check-guard-manifest: unknown option ${unknown.join(", ")}. It implements ${KNOWN_OPTIONS.join(", ")} and nothing else, so this run would not have done what the option says.`,
    );
    return { ok: false, json: false };
  }
  return { ok: true, json: argv.includes("--json") };
}

if (require.main === module) {
  const options = parseOptions(process.argv.slice(2));
  if (!options.ok) process.exit(2);
  process.exit(report(audit(), { json: options.json }));
}

module.exports = { audit, report, parseOptions, KNOWN_OPTIONS, ciSteps, ciStepsByJob, ciJobs, ciScriptRuns, scriptFiles, e2ePinnedUsages, runsScript };
