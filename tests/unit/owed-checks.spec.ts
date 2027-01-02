// What a head owes, as opposed to what has reported on it. The row this closes: the check-runs list
// answers "what has reported" and cannot answer "what is owed", so a run never created, a run created
// with no job started, and a run a scope job skipped are one absence there. On 27 Dec a reader saw that
// absence on `bf882dbd` and concluded a lane would never report, citing a `paths:` filter that neither
// e2e.yml nor ui-e2e.yml has - the lane existed and was queued.
//
// What this file has to prove, and each case is one of them:
//   - the four states are four different answers, and a run with no jobs is not the same fact as no run
//     at all. This is the case that would red if two of them were collapsed back into one absence,
//     which is the defect the script exists to remove;
//   - the scope job's conclusion is carried where the workflow has one, and its absence is not invented
//     where it has none;
//   - a workflow that cannot report on a pull is not listed, because a permanent `no-run` line under
//     every head would be the same noise in the other direction;
//   - a workflow file the read cannot parse is reported with the reason rather than skipped;
//   - the command line runs end to end on the two payloads, so the wiring - which endpoint, which run,
//     which job - is exercised rather than the rules alone.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { owedChecks, workflowsForPull } = require("../../scripts/lib/owed-checks") as {
  owedChecks: (input: { head: string; workflows: any[]; runs: any[]; jobsByRun: Record<string, any[]> }) => any[];
  workflowsForPull: (dir: string) => any[];
};

const HEAD = "abc123";

// The workflows as the library reads them, declared here rather than read from the tree: these cases are
// about the classification, and a case that took its inputs from .github/workflows would change meaning
// the day a workflow is added.
const workflows = [
  { file: "ci.yml", name: "CI", scopeJob: null },
  { file: "e2e.yml", name: "E2E flows", scopeJob: { id: "e2e-scope", name: "e2e-scope" } },
  { file: "codeql.yml", name: "CodeQL", scopeJob: null },
  { file: "pr-verdict.yml", name: "pr-verdict", scopeJob: null },
];

const runs = [
  { id: 11, name: "CI", path: ".github/workflows/ci.yml", head_sha: HEAD, status: "completed", conclusion: "success" },
  { id: 12, name: "E2E flows", path: ".github/workflows/e2e.yml", head_sha: HEAD, status: "completed", conclusion: "success" },
  { id: 13, name: "CodeQL", path: ".github/workflows/codeql.yml", head_sha: HEAD, status: "queued", conclusion: null },
  // pr-verdict has no run for this head at all.
];

const jobsByRun = {
  "11": [{ name: "main", status: "completed", conclusion: "success" }],
  "12": [
    { name: "e2e-scope", status: "completed", conclusion: "skipped" },
    { name: "flows", status: "completed", conclusion: "skipped" },
  ],
  // 13: a run exists and no job ever started in it.
  "13": [],
};

it("names four different states, and a run with no jobs is not the same fact as no run", () => {
  const entries = owedChecks({ head: HEAD, workflows, runs, jobsByRun });
  const byName = Object.fromEntries(entries.map((entry) => [entry.workflow, entry]));

  expect(byName["CI"].state).toBe("completed");
  expect(byName["E2E flows"].state).toBe("completed");
  expect(byName["CodeQL"].state).toBe("no-jobs");
  expect(byName["pr-verdict"].state).toBe("no-run");

  // The defect this script exists for, stated as an assertion: these two are different answers about a
  // head, and a reader who is shown one absence for both goes looking for a `paths:` filter that is not
  // there. If a later change makes them equal, this line is what fails.
  expect(byName["CodeQL"].state).not.toBe(byName["pr-verdict"].state);
  expect(new Set(entries.map((entry) => entry.state)).size).toBeGreaterThan(1);
});

it("carries the scope job's conclusion where the workflow has one, and invents none where it has not", () => {
  const byName = Object.fromEntries(owedChecks({ head: HEAD, workflows, runs, jobsByRun }).map((entry) => [entry.workflow, entry]));

  // A completed run whose suite was skipped by its scope job: the run's own conclusion is success, and
  // that is exactly the sentence the check-runs list cannot say.
  expect(byName["E2E flows"].conclusion).toBe("success");
  expect(byName["E2E flows"].scope).toEqual({ name: "e2e-scope", status: "completed", conclusion: "skipped" });
  expect(byName["CI"].scope).toBeNull();
});

it("reports a pending run as pending, whatever its status word is", () => {
  const pending = owedChecks({
    head: HEAD,
    workflows: [workflows[0]],
    runs: [{ ...runs[0], status: "in_progress", conclusion: null }],
    jobsByRun: { "11": [{ name: "main", status: "in_progress", conclusion: null }] },
  });

  expect(pending[0].state).toBe("pending");
  expect(pending[0].conclusion).toBeNull();
});

it("ignores a run for a different head, which is how a stale run stops being an answer", () => {
  const other = owedChecks({
    head: "def456",
    workflows: [workflows[0]],
    runs: [{ ...runs[0], head_sha: "abc123" }],
    jobsByRun: { "11": [{ name: "main", status: "completed", conclusion: "success" }] },
  });

  expect(other[0].state).toBe("no-run");
});

it("lists only the workflows that can report on a pull, and reports one it cannot parse", () => {
  const dir = fs.mkdtempSync(path.join(__dirname, "../../.owed-checks-fixture-"));
  try {
    fs.writeFileSync(path.join(dir, "pull.yml"), "name: Pull\non:\n  pull_request:\njobs:\n  main:\n    steps: []\n");
    fs.writeFileSync(path.join(dir, "push-only.yml"), "name: Push only\non:\n  push:\n    branches: [master]\njobs:\n  main:\n    steps: []\n");
    fs.writeFileSync(path.join(dir, "dispatch.yml"), "name: Manual\non: workflow_dispatch\njobs:\n  main:\n    steps: []\n");
    fs.writeFileSync(path.join(dir, "broken.yml"), "name: Broken\non:\n  pull_request:\njobs:\n   bad: [\n");

    // A workflow that listens only for an edit is not owed to a head: `edited` happens to a pull
    // request body, not to a head, so a permanent "no-run" line under every head is the noise the
    // rule above exists to keep out. A workflow that listens for an edit *and* a lifecycle event
    // still is.
    fs.writeFileSync(
      path.join(dir, "edited-only.yml"),
      "name: Body on edit\non:\n  pull_request:\n    types: [edited]\njobs:\n  main:\n    steps: []\n",
    );
    fs.writeFileSync(
      path.join(dir, "edited-and-opened.yml"),
      "name: Both\non:\n  pull_request:\n    types: [opened, edited]\njobs:\n  main:\n    steps: []\n",
    );

    const found = workflowsForPull(dir);
    const names = found.map((workflow) => workflow.file).sort();

    expect(names).toEqual(["broken.yml", "edited-and-opened.yml", "pull.yml"]);
    // A file the read could not parse is a hole in the answer, so it is named with the reason instead of
    // being dropped - a silent skip is the shape this script exists to remove.
    expect(found.find((workflow) => workflow.file === "broken.yml").unreadable).toBeTruthy();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("runs end to end on the two payloads, and says which workflow is in which state", () => {
  const dir = fs.mkdtempSync(path.join(__dirname, "../../.owed-checks-fixture-"));
  try {
    const runsFile = path.join(dir, "runs.json");
    const jobsFile = path.join(dir, "jobs.json");
    fs.writeFileSync(runsFile, JSON.stringify({ workflow_runs: runs }));
    fs.writeFileSync(jobsFile, JSON.stringify({ jobs_by_run: jobsByRun }));

    const run = spawnSync(
      process.execPath,
      ["scripts/owed-checks.mjs", HEAD, "--runs-file", runsFile, "--jobs-file", jobsFile],
      { cwd: path.join(__dirname, "../.."), encoding: "utf8" },
    );

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("no-jobs");
    expect(run.stdout).toContain("no-run");
    expect(run.stdout).toContain("scope=skipped");
    expect(run.stdout).toContain("5 workflow(s)");

    // No head is not a read that found nothing: it is a read that could not happen, and 2 says so.
    const noHead = spawnSync(process.execPath, ["scripts/owed-checks.mjs"], { cwd: path.join(__dirname, "../.."), encoding: "utf8" });
    expect(noHead.status).toBe(2);

    const missing = spawnSync(
      process.execPath,
      ["scripts/owed-checks.mjs", HEAD, "--runs-file", path.join(dir, "nope.json"), "--jobs-file", jobsFile],
      { cwd: path.join(__dirname, "../.."), encoding: "utf8" },
    );
    expect(missing.status).toBe(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
