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
// environment assignment, a heap flag, both. 37 of the job's 47 steps are selected at the head this
// was cut against, and the other ten are not scripts at all (they start jest, nx or tsc directly).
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
//   node tools/run-main-gates.mjs            run what it can, exit 1 on a failure
//   node tools/run-main-gates.mjs --list     print the selected steps and their commands
//   node tools/run-main-gates.mjs --only <substring>   narrow to steps whose name matches
//   node tools/run-main-gates.mjs --allow <substring>  name a failure that is the environment
//
// Exit 2 when it selected nothing: a scan that read no step is a failure, not a pass. `--allow`
// needs at least four characters, because a one-letter needle would exempt most of the job and still
// print as deliberate.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? null : argv[at + 1];
};
const only = flag("only");
const allow = (flag("allow") ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
const short = allow.find((entry) => entry.length < 4);
if (short) {
  console.error(`run-main-gates: --allow "${short}" is under four characters, so it would exempt far more than it names`);
  process.exit(2);
}

const workflow = yaml.load(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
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

const lines = (run) => run.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
const steps = main.steps
  .map((step, index) => ({
    index,
    name: String(step.name ?? "").trim(),
    run: String(step.run ?? "").trim(),
    condition: typeof step.if === "string" ? step.if.trim() : "",
  }))
  .filter((step) => lines(step.run).some(invokesScript));

const selected = only ? steps.filter((step) => step.name.toLowerCase().includes(only.toLowerCase())) : steps;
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

let failed = 0;
let allowed = 0;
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
    output = execFileSync("sh", ["-c", step.run], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    ok = false;
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  const ms = Date.now() - started;
  ran += 1;
  if (ok) {
    console.log(`PASS  ${step.name}  (${ms}ms)`);
    continue;
  }
  if (/This repository targets Node \d+/.test(output)) {
    refusedRuntime += 1;
    const why = output.split("\n").find((line) => /This repository targets Node \d+/.test(line))?.trim() ?? "";
    console.log(`RUNTIME ${step.name} - it refused this runtime rather than judging the tree:\n      ${why}`);
    continue;
  }
  const exempt = allow.some((needle) => `${step.name} ${step.run}`.toLowerCase().includes(needle.toLowerCase()));
  if (exempt) {
    allowed += 1;
    console.log(`ALLOW ${step.name}  (${ms}ms) - named on the command line`);
    continue;
  }
  failed += 1;
  console.log(`FAIL  ${step.name}  (${ms}ms)\n    ${step.run.split("\n").map((line) => line.trim()).join("\n    ")}`);
  for (const line of output.trim().split("\n").slice(-12)) console.log(`    ${line}`);
}

console.log(
  `\nrun-main-gates: ${selected.length} selected from the workflow's main job, ${ran} run, ${failed} failed` +
    (allowed ? `, ${allowed} allowed by name` : "") +
    (refusedRuntime ? `, ${refusedRuntime} refused the runtime` : "") +
    (skipped ? `, ${skipped} not run and named above` : "") +
    ".",
);
process.exit(failed === 0 ? 0 : 1);
