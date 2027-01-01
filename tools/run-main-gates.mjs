#!/usr/bin/env node
// The gates a cut has to pass, taken from the workflow rather than from memory.
//
// A PR body's gates line is typed by whoever cut, and the set of checks CI actually runs is larger
// than anything anyone types. Twice on 2026-12-29 a cut was pushed with a step in `main` red and a
// gates line that was true of the checks it listed: once a money-refusal surface check, once an
// optional-column filter whose pin moved when the cut edited the function it pins. Both were caught
// by a reviewer rather than by the cutter. The difference between the two sets is where landings
// break, so this runs the workflow's own commands.
//
// The source is `.github/workflows/ci.yml`, job `main`. A step is selected when any line of its
// `run:` invokes `node` on a path under `scripts/`, whatever comes before it - an inline
// environment assignment, a heap flag, both - or when it runs the test suite itself, `npm run
// test:unit` or `npm run test:integration`, piped into the log the annotations step reads: that is
// the one step whose output the case names come from, and the population used to leave it out.
//
// The steps outside the population are printed by name at the end of every run, with the reason each
// one is outside it, and that list is where the count lives. This paragraph does not carry one. An
// earlier version carried two - a count of selected steps, beside an enumeration it had drifted
// from - and both were wrong on the next review, in opposite directions. The list is the
// enumeration; a sentence beside it that re-lists or re-counts it is a second place for it to go
// wrong.
//
// `--only` narrows what runs and is accounted for on its own line, so the reader's arithmetic
// (selected + filtered + unselected = the job's steps) closes under a filter too. The first version of
// this list did not print it, and a reviewer's finding was exact: under `--only` the header said
// "1 selected" beside "10 of the main job's 47 steps were NOT selected", which adds to a job of 11.
//
// That list is not decoration. A step this tool selects and cannot run prints a SKIP with its
// reason; a step it never selects used to print nothing at all, so a row of 33 PASS read as "the
// job's gates passed" while the unit suite - the step that judges the whole spec tree - was not in the row
// and was not named anywhere. On 2026-12-29 that gap was found by reading the workflow against this
// tool's output rather than by a red, and a silent omission is the one failure this tool exists to
// prevent.
//
// Selected is not the same as runnable, and the difference is printed rather than dropped:
//
//   - a step with an `if:` is SKIPped unless the condition is `always()`: CI decides the rest from an
//     earlier step's outcome, and this tool cannot. `Name the failing cases` is gated on the unit
//     suite having failed.
//   - a step that is told to read a file (`--log`, `-o`, `--report`) is SKIPped when the file is not
//     here. `The unit suite's counts on the run page` reads `/tmp/ci-logs/unit.log`, and
//     `unit-summary.js` exits 0 on a missing log while saying it counted nothing.
//   - a step whose run block does more than one `node scripts/...` command is SKIPped: running the
//     fragment it recognises would judge a file an earlier command was meant to write. The first
//     version of this tool did exactly that for `Lint`, and a reviewer handed it a fabricated
//     `eslint-report.json` and got `PASS Lint` for a lint that never ran.
//   - a type gate (`scripts/typecheck-*`) is SKIPped and named: it compiles the tree with a 6GB heap
//     and belongs to the type-gate commands in `docs/gates-before-a-cut.md`, which a cut runs itself.
//
// A step that refuses the runtime is `RUNTIME`, read off the Node floor's own sentence
// (`This repository targets Node <n> ...`) rather than matched by script name; every process that
// shells into jest refuses with that text, and `check-node-version.js:82` is the only place it is
// written.
//
// CI passes environment between steps through `$GITHUB_ENV`, and a job's later steps depend on it: the
// step that builds redis-server writes `REDIS_TEST_BIN` there and the unit suite inherits it. This tool
// runs the same steps, so it hands each one a `$GITHUB_ENV` file and applies what the step wrote
// before running the next, printing each variable it carried. Without that, a step that installs what
// a later step needs reads as a tree failure - which is what the redis build did here until
// 2026-12-31, four suites at a time.
//
// A step that fails because this box lacks something the workflow installs for itself is `ENV`, read
// off the dependency's own sentence in the output rather than off a step's name. The redis build is
// one command - `node scripts/ensure-redis.mjs` - so this tool selects it and `--list` prints it as
// SELECTED with that command under it, and a lane reading `--list` should expect to see it there.
// Before that cut the step was eight lines of shell, the tool reported it as not selected, and the
// suites that start their own Redis threw "No redis-server found" - four tree failures on 2026-12-31,
// every other suite green. What the ENV label is still for is the box that cannot build it: no
// network, so the download fails, and a temp root that cannot make a directory. The same shape turns a temp root that cannot
// make a directory into fifteen red suites at `mkdtemp`. Neither is a claim about the tree, so
// neither is counted as one: the step prints a single ENV line naming what the box lacks, the remedy,
// and every spec the output blamed, and the run exits 3 when nothing else failed. That is a state a
// reader can tell from a green run and from a red tree, which is the whole point - a lane that learns
// to read four red suites as normal learns it about every red after them.
//
//   node tools/run-main-gates.mjs            run what it can, exit 1 on a failure
//   node tools/run-main-gates.mjs --list     print the selected steps and their commands
//   node tools/run-main-gates.mjs --only <substring>   narrow to steps whose name matches
//   node tools/run-main-gates.mjs --allow <substring>  name a failure that is the environment
//   node tools/run-main-gates.mjs --workflow <path>    read another workflow, resolved against the
//                                            working directory, and run its steps from there
//
// `--workflow` exists so a case can give this tool a step that passes and a step that fails, which is
// the only way to check the labels a reader acts on: every workflow in this tree is the tool's own
// choice, so without it a case can only read what this repository happens to run today.
//
// Exit 2 when it selected nothing: a scan that read no step is a failure, not a pass. Exit 3 when
// the run finished and the only steps that failed were ones this box could not supply - a refusal
// of the box, not a verdict on the tree, and never a pass. `--allow`
// needs at least four characters, because a one-letter needle would exempt most of the job and still
// print as deliberate.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

// The instrument the workflows already use to name failing cases, so this runner reports the same
// names from the same parser rather than a second one that can drift. The formatter is in
// scripts/lib/failing-case-lines.js so it can be tested without running this file's main job.
import failingCaseLines from "../scripts/lib/failing-case-lines.js";

const { caseLines } = failingCaseLines;

/**
 * Which parser reads this step's output.
 *
 * `annotationsFor` knows three flavours: jest (`FAIL <spec>` plus `● <case>` blocks), the flows
 * runner, and the commit-identity gate. A step outside those three has no parser, and the tail is
 * the only view of it.
 */
const flavourOf = (run) => {
  // By the command, not by the word: a step that mentions jest in a path or a flag is not a jest run,
  // and the step that carries `--flavour jest` is the annotations step rather than a suite.
  if (lines(run).some((line) => invokesSuite(line) || /(?:^|\s)npx?\s+jest\s+(?:-c|--config)\b/.test(line))) {
    return "jest";
  }
  if (lines(run).some((line) => /(?:^|\s)npx?\s+flows\b/.test(line))) return "flows";
  if (lines(run).some((line) => /node\s+scripts\/check-commit-identity\.js/.test(line))) return "identity";
  return null;
};


const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? null : argv[at + 1];
};
// The workflow decides the population and the steps run from the tree it belongs to, so a workflow
// named on the command line is read against the working directory rather than this file's own repo.
const workflowAt = flag("workflow");
const root = workflowAt ? process.cwd() : join(dirname(fileURLToPath(import.meta.url)), "..");
const only = flag("only");
const allow = (flag("allow") ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
const short = allow.find((entry) => entry.length < 4);
if (short) {
  console.error(`run-main-gates: --allow "${short}" is under four characters, so it would exempt far more than it names`);
  process.exit(2);
}

const workflowFile = workflowAt ? resolve(workflowAt) : join(root, ".github/workflows/ci.yml");
const workflow = yaml.load(readFileSync(workflowFile, "utf8"));
if (workflowAt) {
  // A real run pointed at another workflow must not read as a run of this repo's gates, so the file
  // it read and the tree it ran from are named before any label is printed.
  console.log(
    `run-main-gates: reading ${workflowFile} instead of this repo's .github/workflows/ci.yml, ` +
      `and running its steps from ${root}`,
  );
}
const main = workflow?.jobs?.main;
if (!main?.steps) {
  console.error("run-main-gates: the workflow has no `main` job with steps");
  process.exit(2);
}

// The matcher is a token scan rather than a regular expression, and not for taste: CodeQL flagged the
// first version of it - "Inefficient regular expression", high severity, on
// `(?:(?:\s+--?[\w-]+(?:=\S+)?)*` - as a nested quantifier that backtracks exponentially on a line
// like `node - -- - -- -`. The input here is this repository's own workflow rather than a stranger's
// request, so the practical risk was small and the check was still right: a file whose whole job is
// to parse a config should not carry a matcher that can be hung by a pathological line. Splitting on
// whitespace is linear, and it is also easier to read, which matters more here than in most files -
// this decides which steps are in the population.
const tokensOf = (line) => line.split(/\s+/).filter(Boolean);

/** Leading `NAME=value` assignments, then the command word. */
const commandTokensOf = (line) => {
  const tokens = tokensOf(line);
  let at = 0;
  while (at < tokens.length && /^[A-Z_][A-Z0-9_]*=/.test(tokens[at])) at += 1;
  return tokens.slice(at);
};

/**
 * Whether a line runs `node` on a path under scripts/, whatever comes before it and whatever sits
 * between them. One forward pass: a `scripts/` token with a `node` token somewhere before it.
 *
 * The first version of this walked forward from `node`, skipped the tokens that began with `-`, and
 * stopped at the first that did not - which is a list of shapes rather than a rule. A heap flag
 * written with a space (`--max-old-space-size 4096`), a preload (`-r dotenv/config`) and a loader
 * (`--loader ts-node/esm`) each put a bare value where the walk expected the script, and the step
 * fell out of the population with no line saying so. Only the `=` form was selected. A silent drop
 * is the one failure this tool exists to prevent, so the walk is gone: a `node` before a
 * `scripts/` token is the fact, and there is nothing to enumerate.
 */
const invokesScript = (line) => {
  const tokens = tokensOf(line);
  const nodeAt = tokens.indexOf("node");
  if (nodeAt === -1) return false;
  return tokens.slice(nodeAt + 1).some((token) => token.startsWith("scripts/"));
};

/**
 * Whether a line runs the test suite itself, piped into the log the annotations step reads:
 * `npm run test:unit 2>&1 | tee /tmp/ci-logs/unit.log`.
 *
 * This is the step that judges the whole spec tree, and it was outside the population because it
 * invokes no script under `scripts/` - so the tool never ran it, its FAIL branch never saw jest
 * output, and the case names the formatter exists for had no caller. The rule is the command the
 * repository runs its suites with, not the presence of a `node` token.
 */
const invokesSuite = (line) => /(?:^|\s)(?:npm|pnpm|yarn)\s+run\s+test:(?:unit|integration)\b/.test(line);

/** Shell syntax that means the line is more than one command. */
const SEPARATORS = /[;|&>]/;

/**
 * Whether the line is one command and nothing else: optional env assignments, then `node` with
 * whatever flags it likes, then a path under `scripts/`, and no shell separator anywhere.
 */
const isPlainCommand = (line) => {
  if (SEPARATORS.test(line)) return false;
  const tokens = commandTokensOf(line);
  if (tokens[0] !== "node") return false;
  return tokens.slice(1).some((token) => token.startsWith("scripts/"));
};

/**
 * The suite step's own shape: make the log directory, set `pipefail` so the step's status is the
 * suite's rather than `tee`'s, then one command piped into `tee <log>`. It is several lines of shell,
 * so `reasonOf` skipped it even once the population admitted it - a step selected and then skipped is
 * still a step whose output nobody reads. Narrow on purpose: every line is one of those three, and
 * the piped line has to be the only command in the block.
 */
const isCaptureBlock = (step) => {
  const block = lines(step.run);
  if (block.length < 2) return false;
  const piped = block.filter((line) => /\|\s*tee\s+\S+/.test(line));
  if (piped.length !== 1) return false;
  return block
    .filter((line) => line !== piped[0])
    .every((line) => /^mkdir\s+-p\s+\S+$/.test(line) || /^set\s+-o\s+pipefail$/.test(line));
};

const lines = (run) => run.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
const allSteps = main.steps.map((step, index) => ({
  index,
  name: String(step.name ?? "").trim(),
  run: String(step.run ?? "").trim(),
  uses: String(step.uses ?? "").trim(),
  condition: typeof step.if === "string" ? step.if.trim() : "",
}));
const runsScript = (step) => lines(step.run).some((line) => invokesScript(line) || invokesSuite(line));
const steps = allSteps.filter(runsScript);
const unselected = allSteps.filter((step) => !runsScript(step));

// A step outside the population is named the way a reader would look for it: its name, or the
// command it runs when the workflow left it unnamed. `actions/checkout@v4` has no name and no run
// block, and printing "step 1" for it would be the same silent drop in a different costume.
const labelOf = (step) => step.name || lines(step.run)[0] || step.uses || `step ${step.index + 1}`;

const whyNotSelected = (step) => {
  if (step.uses) return "a marketplace action, so this box runs nothing for it";
  const block = lines(step.run);
  if (block.length === 0) return "it has no run block";
  if (block.length === 1) return "one command, but not `node` on a script under `scripts/`";
  return `${block.length} lines of shell, and none of them runs \`node\` on a script (it starts \`${block[0]}\`)`;
};

const printFiltered = () => {
  if (filtered === 0) return;
  console.log(
    `run-main-gates: ${filtered} of the ${steps.length} steps this tool selects were not run: ` +
      `\`--only "${only}"\` filtered them out.`,
  );
};

const printUnselected = () => {
  if (unselected.length === 0) return;
  console.log(
    `\nrun-main-gates: ${unselected.length} of the main job's ${allSteps.length} steps were NOT selected, ` +
      "so nothing here judged them:",
  );
  for (const step of unselected) {
    console.log(`  not selected  step ${step.index + 1}  ${labelOf(step)} - ${whyNotSelected(step)}`);
  }
};

const selected = only ? steps.filter((step) => step.name.toLowerCase().includes(only.toLowerCase())) : steps;
// `--only` shrinks the population this tool runs. It must not shrink the accounting: a reader who adds
// the summary's "N selected" to the unselected list's "K of the job's T steps" gets a job of N + K, and
// under a filter that is a job of 11 out of 47. The filtered steps are named by their count here so the
// arithmetic closes, and the case beside this file asserts the sum rather than trusting the sentence.
const filtered = steps.length - selected.length;
if (selected.length === 0) {
  console.error(
    `run-main-gates: selected no step${only ? ` for --only "${only}"` : ""} out of ${steps.length} in the main job. ` +
      "A scan that matched nothing has judged nothing, so it is a failure rather than a pass.",
  );
  process.exit(2);
}
if (argv.includes("--list")) {
  for (const step of selected) console.log(`${step.name}\n    ${step.run}`);
  console.log(`\n${selected.length} step(s) selected from the main job`);
  printFiltered();
  printUnselected();
  process.exit(0);
}

/**
 * A path the step is told to read, if it is told to read one: `--log <path>`, `-o <path>`,
 * `--report <path>`. An earlier step in the job writes it, and outside the job it is absent - a
 * script handed a missing log may still exit 0 and say it read nothing (`unit-summary.js` does
 * exactly that), which would print as a pass for a step that judged nothing.
 */
const artifactOf = (run) => {
  const match = run.match(/(?:--log|--report|-o)\s+(\S+)/);
  return match ? match[1] : null;
};

const reasonOf = (step) => {
  if (step.condition && step.condition !== "always()") return `CI runs it only when ${step.condition}`;
  // The suite step is runnable: its log is written by its own block rather than handed to it by an
  // earlier step. Without this, `artifactOf` reads the `-o` in `set -o pipefail` as the `-o <path>`
  // flag it looks for and skips the step with a sentence about a file nobody asked it to read.
  if (isCaptureBlock(step)) return null;
  const block = lines(step.run);
  if (!block.every((line) => isPlainCommand(line))) {
    // The reason names what failed rather than a cause it has not measured. The sentence used to say
    // "more than one node scripts command" for both shapes, and the step it fired on is a six-line
    // shell script whose commands are `npx` - neither "node scripts" nor "more than one command" in
    // the sense the sentence implied.
    if (block.length > 1) return `its run block is ${block.length} lines of shell, not one command`;
    const separator = block[0].match(SEPARATORS);
    return separator
      ? `its run block is one line carrying shell syntax (\`${separator[0]}\`), so it is more than one command`
      : "its run block is not one node scripts command";
  }
  if (/scripts\/typecheck-/.test(step.run)) return "a type gate: run the type-check commands in docs/gates-before-a-cut.md";
  const artifact = artifactOf(step.run);
  if (artifact && !existsSync(join(root, artifact)) && !existsSync(artifact)) {
    return `it reads ${artifact}, which an earlier step in the job writes and this tree does not have`;
  }
  return null;
};

// The dependencies a step's suite needs and a box may not have. Each entry is the sentence the
// dependency's own failure carries, so a step is classified on evidence rather than on its name - the
// rule `RUNTIME` already follows, and the reason a step renamed tomorrow still reads correctly.
const ENVIRONMENT_NEEDS = [
  {
    marker: /No redis-server found/,
    needs: "redis-server",
    remedy: "install redis-server, or point REDIS_TEST_BIN at the binary",
  },
  {
    // The temp root refusing to make a directory: EMLINK is the entry limit, ENOSPC and EACCES the
    // other two ways a box says no. Anchored on mkdtemp so an unrelated EACCES in a step's own output
    // is not read as this.
    marker: /(?:EMLINK|ENOSPC|EACCES)[^\n]*mkdtemp|mkdtemp[^\n]*(?:EMLINK|ENOSPC|EACCES)/,
    needs: "a writable temp directory",
    remedy: "clear stale entries from the temp root, or point TMPDIR at one with room",
  },
];

// The file CI gives a step to write environment into, made per run so two runs cannot read each
// other's variables, and removed on the way out.
const githubEnvFile = `${tmpdir()}/run-main-gates-env-${process.pid}`;
writeFileSync(githubEnvFile, "");
const applyGithubEnv = () => {
  if (!existsSync(githubEnvFile)) return [];
  const written = readFileSync(githubEnvFile, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line));
  writeFileSync(githubEnvFile, "");
  for (const line of written) {
    const at = line.indexOf("=");
    process.env[line.slice(0, at)] = line.slice(at + 1);
  }
  return written;
};

let failed = 0;
let refusedEnvironment = 0;
let allowed = 0;
let overrode = 0;
let skipped = 0;
let refusedRuntime = 0;
let ran = 0;
for (const step of selected) {
  const reason = reasonOf(step);
  if (reason) {
    skipped += 1;
    console.log(`SKIP  ${step.name} - ${reason}`);
    continue;
  }
  const started = Date.now();
  let ok = true;
  let output = "";
  try {
    // bash, because that is the shell CI runs a `run:` block with on a Linux runner, and the suite
    // step depends on it: `set -o pipefail` is what makes the step's status the suite's rather than
    // tee's, and `sh` here is dash, which refuses the option and fails the step for the wrong reason.
    output = execFileSync("bash", ["-c", step.run], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GITHUB_ENV: githubEnvFile },
    });
  } catch (error) {
    ok = false;
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  const ms = Date.now() - started;
  ran += 1;
  // What the step wrote for the steps after it, applied whether it passed or failed: CI carries the
  // file either way, and a step that fails after exporting has still exported.
  for (const entry of applyGithubEnv()) console.log(`ENVSET ${step.name} carried ${entry} to the steps after it`);
  // A step that ran under the escape is not the same fact as one that ran on the pinned Node, and a
  // PASS line cannot say so: the escape's own warning goes to the step's output, which this tool prints
  // only when the step fails. So the override is a label of its own, on the PASS line and in the
  // summary beside the refusal it stands in for - a reader scanning either one sees it without opening
  // the step. The sentence is the guard's, not a second copy of its numbers.
  const override = output.split("\n").map((entry) => entry.trim()).find((entry) => entry.includes("ALLOW_UNSUPPORTED_NODE overrode the runtime"));
  if (override) overrode += 1;
  // One decision, printed by every branch that emits a line. The count is taken here and the sentence
  // is printed here, so a branch cannot add to the number without saying what it counted: the first
  // version incremented before the branch and printed only on PASS and FAIL, so an allowed step under
  // the escape read as "ALLOW ... named on the command line" while the summary claimed an override
  // nobody had been shown, and the RUNTIME branch did the same. `overrideNote` is the sentence without
  // the runner's workflow-command prefix; `overrideLine` is how a branch that is not a PASS shows it.
  const overrideNote = override ? override.replace(/^::warning::/, "") : null;
  const overrideLine = overrideNote ? `    ${overrideNote}` : null;
  if (ok) {
    console.log(
      overrideNote ? `PASS  ${step.name}  (${ms}ms) - overrode the runtime: ${overrideNote}` : `PASS  ${step.name}  (${ms}ms)`,
    );
    continue;
  }
  if (/This repository targets Node \d+/.test(output)) {
    refusedRuntime += 1;
    const why = output.split("\n").find((line) => /This repository targets Node \d+/.test(line))?.trim() ?? "";
    console.log(`RUNTIME ${step.name} - it refused this runtime rather than judging the tree:\n      ${why}`);
    if (overrideLine) console.log(overrideLine);
    continue;
  }
  const need = ENVIRONMENT_NEEDS.find((entry) => entry.marker.test(output));
  if (need) {
    refusedEnvironment += 1;
    const specs = [...new Set(output.match(/tests\/[^\s:'"\])]+\.[a-z]+/g) ?? [])];
    // The need is on the label line itself, so a reader grepping for ENV sees what the box lacked
    // without reading the indented lines under it.
    console.log(`ENV   ${step.name}  (${ms}ms) - it refused this box, not the tree (needs ${need.needs}):`);
    console.log(`      ${need.remedy}`);
    if (specs.length) {
      console.log(`      ${specs.length} path(s) the output blamed: ${specs.join(", ")}`);
    }
    continue;
  }
  const exempt = allow.some((needle) => `${step.name} ${step.run}`.toLowerCase().includes(needle.toLowerCase()));
  if (exempt) {
    allowed += 1;
    console.log(`ALLOW ${step.name}  (${ms}ms) - named on the command line`);
    // Named and allowed is still not judged on the pinned Node, and this is the reachable arm: a
    // documented flag on the step most likely to carry the escape.
    if (overrideLine) console.log(overrideLine);
    continue;
  }
  failed += 1;
  console.log(`FAIL  ${step.name}  (${ms}ms)\n    ${step.run.split("\n").map((line) => line.trim()).join("\n    ")}`);
  if (overrideLine) console.log(overrideLine);
  // The case names come first, from the same parser the workflows use. Until this line existed the
  // only view of a failure was the last twelve lines of output, and jest prints its
  // "Summary of all failing tests" ABOVE the closing counts - so those twelve lines were the counts,
  // and the case name survived only when the output happened to be short. That is how a sweep came
  // back "1 failed of 101" with nobody able to name the case.
  const flavour = flavourOf(step.run);
  const { lines: caseOutput, named } = caseLines(output, flavour);
  if (named) {
    for (const line of caseOutput) console.log(`    ${line}`);
  } else {
    // A cap that hides a summary is the defect one level up, so the tail stays only where there is
    // nothing better to show, and it says so rather than reading as the whole story.
    console.log(
      flavour
        ? `    (the ${flavour} parser named no failing case in this output; last 12 lines follow)`
        : "    (this step has no case parser - it is not jest, the flows runner or the identity gate - so the last 12 lines follow)",
    );
    for (const line of output.trim().split("\n").slice(-12)) {
      // The override sentence is printed above as the reason; repeating it here because it happens to
      // fall inside the tail is the duplication that made the FAIL arm look covered when it was not.
      // Compared against the RAW line, which still carries the `::warning::` prefix: comparing the
      // stripped note against it never matched, so the sentence printed twice on every failure whose
      // tail reached it - measured on a one-step tree, and pinned by the case beside this file.
      if (override && line.trim() === override) continue;
      console.log(`    ${line}`);
    }
  }
}

console.log(
  `\nrun-main-gates: ${selected.length} selected from the workflow's main job, ${ran} run, ${failed} failed` +
    (allowed ? `, ${allowed} allowed by name` : "") +
    (refusedRuntime ? `, ${refusedRuntime} refused the runtime` : "") +
    (refusedEnvironment ? `, ${refusedEnvironment} refused the environment` : "") +
    (overrode ? `, ${overrode} overrode the runtime` : "") +
    (skipped ? `, ${skipped} not run and named above` : "") +
    ".",
);
printFiltered();
printUnselected();
rmSync(githubEnvFile, { force: true });
process.exit(failed > 0 ? 1 : refusedEnvironment > 0 ? 3 : 0);
