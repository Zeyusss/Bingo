#!/usr/bin/env node
// Does each gating workflow's "Service logs" step still behave like a diagnostic?
//
// The step exists to explain a failure and must never add one. Both suites carried it unguarded
// - `for f in /tmp/e2e/*.log; do ... done` with `if: always()` - so a run whose services never
// started failed at the teardown and the run page named the step that broke instead of the one
// that failed. e2e.yml was fixed in #1515; ui-e2e.yml carried the same body one file away until
// this check was widened to read it too, which is the reason the check reads a list of
// workflows rather than a path.
//
// So this reads each step's own `run:` block out of the workflow at run time and executes it in
// the filesystem states that matter. The blocks are the workflows', not copies kept here: edit
// a workflow and this check runs the edit.
//
// The two suites need different states, because their /tmp/e2e is not the same place. ui-e2e.yml
// writes a Stripe stand-in log before any service starts, so a `.log` file existing there is not
// evidence that anything came up: a stub-only directory is the "nothing started" state, and the
// step has to say so instead of printing the stub.
const { execFileSync } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const ROOT = join(__dirname, "..");
const STEP_NAME = "Service logs";
const LOG_DIR = "/tmp/e2e";
const TIMEOUT_MS = 60000;

// The `run:` block of the step called `name:`, with the YAML indentation removed. Scanned by
// hand rather than by a YAML parser so this check has no dependency the workflow job does not
// already install, and so a failure is a sentence about the step rather than a stack trace.
function extractRunBlock(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^\\s*- name: ${name}\\s*$`).test(line));
  if (start < 0) throw new Error(`no step named "${name}" in the workflow`);
  const stepIndent = (lines[start].match(/^\s*/) || [""])[0].length;

  // The step ends where the next one begins. Searching the whole file for the first `run: |`
  // would execute a later step's body and report its findings as this step's: a step whose run
  // became a one-liner, with any later step carrying a block, is exactly that shape.
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const indent = (lines[i].match(/^\s*/) || [""])[0].length;
    if (lines[i].trim() !== "" && indent <= stepIndent && /^\s*- /.test(lines[i])) {
      end = i;
      break;
    }
  }

  const runAt = lines.findIndex((line, index) => index > start && index < end && /^\s*run: \|\s*$/.test(line));
  if (runAt < 0) throw new Error(`the "${name}" step has no "run: |" block`);
  const runIndent = (lines[runAt].match(/^\s*/) || [""])[0].length;

  // The body's own indentation comes from its first non-empty line rather than from
  // `runIndent + 2`. YAML allows a block scalar to sit deeper than the minimum, and slicing by
  // an assumed offset would then hand bash lines with leading spaces instead of refusing them:
  // a scanner that slices silently is the shape this check exists to catch.
  let bodyIndent = -1;
  const body = [];
  for (let i = runAt + 1; i < end; i += 1) {
    const line = lines[i];
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    const indent = (line.match(/^\s*/) || [""])[0].length;
    if (indent <= runIndent) break;
    if (bodyIndent < 0) bodyIndent = indent;
    if (indent < bodyIndent) {
      throw new Error(`the "${name}" step's run block changes indentation at line ${i + 1}, so it cannot be read as one block`);
    }
    body.push(line.slice(bodyIndent));
  }
  while (body.length && body[body.length - 1] === "") body.pop();
  if (body.length === 0) throw new Error(`the "${name}" step's run block is empty`);
  return body.join("\n");
}

// The step runs against a fixed absolute path, so the states are made and unmade here. It
// refuses to start if /tmp/e2e already holds anything: on a developer's machine that directory
// is a real run's logs, and a check is not allowed to delete them to make a point.
function requireCleanLogDir() {
  if (!existsSync(LOG_DIR)) return;
  const entries = readdirSync(LOG_DIR);
  if (entries.length > 0) {
    throw new Error(`${LOG_DIR} already holds ${entries.length} entr(ies); this check will not clear it`);
  }
}

function runBlock(block) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-service-logs-"));
  const script = join(dir, "step.sh");
  writeFileSync(script, block);
  try {
    // A step block that ever waits - a tail -f, a read on a fifo - would hang the guard job
    // instead of failing it, so the child gets a deadline of its own.
    // `-e`, because GitHub runs a `run:` step as `bash -e {0}`: a regression that adds an
    // unguarded command in the middle exits 0 under a plain bash and reds the job, which is the
    // shape this check exists to catch. Measured: `false` then `echo after` is rc 0 under bash
    // and rc 1 under bash -e.
    const output = execFileSync("bash", ["-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: TIMEOUT_MS,
    });
    return { code: 0, output };
  } catch (error) {
    const timedOut = error.signal === "SIGTERM" || error.code === "ETIMEDOUT";
    return {
      code: timedOut ? 124 : error.status === undefined ? 1 : error.status,
      output: `${error.stdout || ""}${error.stderr || ""}`,
      timedOut,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const clear = () => rmSync(LOG_DIR, { recursive: true, force: true });
const write = (name, body) => {
  mkdirSync(LOG_DIR, { recursive: true });
  writeFileSync(join(LOG_DIR, name), body);
};

// Each workflow names its own states. A state is a name, a setup, and what the block has to do.
const WORKFLOWS = [
  {
    file: ".github/workflows/e2e.yml",
    states: [
      {
        name: "no logs at all",
        setup: clear,
        expect: ({ code, output }) => [
          code === 0 ? null : `with ${LOG_DIR} absent the step exited ${code} instead of 0`,
          /no service logs/.test(output) ? null : `with ${LOG_DIR} absent the step did not say there were no service logs; it printed: ${output.trim().slice(0, 200)}`,
        ],
      },
      {
        name: "one service log",
        setup: () => {
          clear();
          write("api-gateway.log", "line one\nline two\n");
        },
        expect: ({ code, output }) => [
          code === 0 ? null : `with one log the step exited ${code} instead of 0`,
          /=== \/tmp\/e2e\/api-gateway\.log/.test(output) ? null : "with one log the step did not print its name",
          /line two/.test(output) ? null : "with one log the step did not print its contents",
          /no service logs/.test(output) ? "with one log present the step still said there were none" : null,
        ],
      },
      {
        name: "the chatting-service log present",
        setup: () => {
          clear();
          write("api-gateway.log", "line one\n");
          write("chatting-service.log", "full log body\n");
        },
        expect: ({ code, output }) => [
          code === 0 ? null : `with the chatting log the step exited ${code} instead of 0`,
          /full chatting-service log/.test(output) && /full log body/.test(output) ? null : "with the chatting-service log present the step did not print it in full",
        ],
      },
      {
        name: "the chatting-service log absent",
        setup: () => {
          clear();
          write("api-gateway.log", "line one\n");
        },
        expect: ({ code, output }) => [
          code === 0 ? null : `with the chatting log missing the step exited ${code} instead of 0`,
          /full chatting-service log/.test(output) ? "with the chatting log missing the step still announced it" : null,
        ],
      },
    ],
  },
  {
    file: ".github/workflows/ui-e2e.yml",
    states: [
      {
        name: "only the Stripe stand-in's log, which is what a run where nothing started holds",
        setup: () => {
          clear();
          write("stripe-stub.log", "stand-in started\n");
        },
        expect: ({ code, output }) => [
          code === 0 ? null : `with only the stand-in's log the step exited ${code} instead of 0`,
          /no service logs/.test(output) ? null : `with only the stand-in's log the step did not say there were no service logs; it printed: ${output.trim().slice(0, 200)}`,
        ],
      },
      {
        name: "one service log and the stand-in's",
        setup: () => {
          clear();
          write("user-ui.log", "next dev ready\n");
          write("stripe-stub.log", "stand-in started\n");
        },
        expect: ({ code, output }) => [
          code === 0 ? null : `with a service log the step exited ${code} instead of 0`,
          /=== \/tmp\/e2e\/user-ui\.log/.test(output) && /next dev ready/.test(output) ? null : "with a service log present the step did not print it",
          /stripe stand-in log/.test(output) ? null : "with a service log present the step did not print the stand-in's log beside it",
          /no service logs/.test(output) ? "with a service log present the step still said there were none" : null,
        ],
      },
      {
        name: "a service log with no stand-in log",
        setup: () => {
          clear();
          write("user-ui.log", "next dev ready\n");
        },
        expect: ({ code, output }) => [
          code === 0 ? null : `with no stand-in log the step exited ${code} instead of 0`,
          /stripe stand-in log/.test(output) ? "with no stand-in log the step announced one" : null,
        ],
      },
    ],
  },
];

function main() {
  requireCleanLogDir();
  const problems = [];
  for (const workflow of WORKFLOWS) {
    let block;
    try {
      block = extractRunBlock(readFileSync(join(ROOT, workflow.file), "utf8"), STEP_NAME);
    } catch (error) {
      problems.push(`${workflow.file}: ${error.message}`);
      continue;
    }
    for (const state of workflow.states) {
      state.setup();
      const result = runBlock(block);
      const found = state.expect(result);
      if (result.timedOut) {
        problems.push(`${workflow.file}, ${state.name}: the step did not finish within ${TIMEOUT_MS / 1000}s`);
        continue;
      }
      for (const problem of found) if (problem) problems.push(`${workflow.file}, ${state.name}: ${problem}`);
    }
  }
  clear();

  if (problems.length > 0) {
    for (const problem of problems) console.error(`e2e service logs: ${problem}`);
    console.error("e2e service logs: the step is a diagnostic and must not fail the job, and must not claim there were no logs when there were");
    process.exit(1);
  }
  const states = WORKFLOWS.reduce((total, workflow) => total + workflow.states.length, 0);
  console.log(
    `e2e service logs: both workflows' own blocks, read from their files, behave across ${states} filesystem states: no logs, one log, the chatting log present and absent, a stand-in-only directory, and a service log with and without the stand-in's`
  );
}

if (require.main === module) main();

module.exports = { extractRunBlock, runBlock, STEP_NAME, WORKFLOWS, LOG_DIR, TIMEOUT_MS };
