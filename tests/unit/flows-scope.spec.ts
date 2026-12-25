// The decision that lets a docs-only pull request skip the end-to-end flows, and - the part that
// matters more - every case where it must not. The flows start the real services against throwaway
// Mongo, Redis and a mail catcher, so a change to a service, a package, the schema or the suite
// itself is exactly what they exist to catch, and each case below that names one of those is the
// proof that the filter cannot swallow it.
//
// Two of these cases are about the workflow rather than the script, because the script alone cannot
// stop the defect coming back: a `paths:` filter restored on the trigger would make the whole
// decision moot by never creating the run, and a `flows` job that stopped depending on the scope
// job would run the suite while the scope job's answer went unread.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const SCRIPT = path.join(__dirname, "../../scripts/flows-scope.mjs");
const WORKFLOW = path.join(__dirname, "../../.github/workflows/e2e.yml");

// What a `pull_request:` trigger may carry, read as a trigger rather than as text. A trigger with
// no content is the only shape that cannot filter: every key GitHub accepts there - `paths`,
// `paths-ignore`, `types`, `branches` - decides whether the run exists at all, which is the defect.
const triggerProblem = (workflow: string) => {
  const lines = workflow.split("\n");
  const at = lines.findIndex((line: string) => /^ {2}pull_request:/.test(line));
  if (at < 0) return "the workflow has no pull_request trigger";
  const inline = lines[at].slice("  pull_request:".length).trim();
  if (inline !== "") return `the trigger carries keys inline: ${inline}`;
  const content: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (line.length - line.trimStart().length <= 2) break;
    content.push(trimmed.split(":")[0]);
  }
  return content.length === 0 ? null : `the trigger carries ${content.join(", ")}`;
};

const decide = (files: string[], event = "pull_request") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-"));
  try {
    const listFile = path.join(dir, "files.txt");
    fs.writeFileSync(listFile, files.join("\n"));
    const stdout = execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", event], { encoding: "utf8" });
    return { needed: !stdout.includes("e2e-flows scope: skip"), stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe("whether the end-to-end flows run", () => {
  it("runs them for a service change, because the flows drive the real services", () => {
    const { needed, stdout } = decide(["apps/order-service/src/controllers/order/cases.ts"]);
    expect(needed).toBe(true);
    expect(stdout).toContain("cases.ts is not a jest test");
  });

  it("runs them for a package change, a schema change and a dependency change", () => {
    expect(decide(["packages/libs/message-read.ts"]).needed).toBe(true);
    expect(decide(["prisma/schema.prisma"]).needed).toBe(true);
    expect(decide(["package.json"]).needed).toBe(true);
    expect(decide(["prisma/migrations/20261201_add_column/migration.sql"]).needed).toBe(true);
  });

  it("runs them for a change to the suite itself, which is what they are", () => {
    expect(decide(["tests/e2e/flows.mjs"]).needed).toBe(true);
    expect(decide(["tests/integration/order-flow.spec.ts"]).needed).toBe(true);
    expect(decide([".github/workflows/e2e.yml"]).needed).toBe(true);
  });

  it("skips them when every changed file is a jest spec the services never load, or documentation", () => {
    const { needed, stdout } = decide([
      "apps/order-service/src/controllers/order/cases.spec.ts",
      "packages/libs/message-read.test.ts",
      "tests/unit/some-unit.spec.ts",
      "docs/setup.md",
      "README.md",
    ]);
    expect(needed).toBe(false);
    expect(stdout).toContain("e2e-flows scope: skip");
  });

  it("runs them for an empty diff, a push and a diff it cannot read", () => {
    expect(decide([]).needed).toBe(true);
    expect(decide(["docs/setup.md"], "push").needed).toBe(true);
    // A base that does not resolve is not an empty diff: the script has to say so and run.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-base-"));
    try {
      const out = path.join(dir, "output.txt");
      const stdout = execFileSync(
        process.execPath,
        [SCRIPT, "--base", "origin/does-not-exist", "--github-output", out],
        { encoding: "utf8" },
      );
      expect(stdout).toContain("could not be read");
      expect(stdout).toContain("so the flows run");
      expect(fs.readFileSync(out, "utf8")).toContain("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the decision where the workflow reads it, for both answers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-out-"));
    try {
      const listFile = path.join(dir, "files.txt");
      fs.writeFileSync(listFile, "docs/setup.md");
      const skipOut = path.join(dir, "skip.txt");
      // The event is named, not inherited. The script falls back to GITHUB_EVENT_NAME, which is
      // `push` in the job that runs this suite on master - and a push always runs the flows - so the
      // same case passed on every pull request and red on master the moment it landed. A case whose
      // answer depends on the runner it happens to be under is not a case about the script.
      execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", "pull_request", "--github-output", skipOut], { encoding: "utf8" });
      expect(fs.readFileSync(skipOut, "utf8").trim()).toBe("needed=false");

      fs.writeFileSync(listFile, "apps/order-service/src/main.ts");
      const runOut = path.join(dir, "run.txt");
      execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", "pull_request", "--github-output", runOut], { encoding: "utf8" });
      expect(fs.readFileSync(runOut, "utf8").trim()).toBe("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the workflow that reads the decision", () => {
  const workflow = fs.readFileSync(WORKFLOW, "utf8");

  it("takes the event from the flag, and falls back to the runner's environment without one", () => {
    // The fallback is the trap this case exists to pin: with no --event the script reads
    // GITHUB_EVENT_NAME, so a docs-only diff skips under a pull request and runs under a push. Both
    // answers are right for the workflow, which passes --event explicitly - but a case that leaves
    // the flag out is asking the runner a question, and the runner answers differently on master.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-event-"));
    try {
      const listFile = path.join(dir, "files.txt");
      fs.writeFileSync(listFile, "docs/setup.md");
      const named = path.join(dir, "named.txt");
      execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", "pull_request", "--github-output", named], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: "push" },
      });
      expect(fs.readFileSync(named, "utf8").trim()).toBe("needed=false");

      const inherited = path.join(dir, "inherited.txt");
      execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--github-output", inherited], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: "push" },
      });
      expect(fs.readFileSync(inherited, "utf8").trim()).toBe("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not filter the pull request, because a filtered-out workflow creates no run", () => {
    expect(triggerProblem(workflow)).toBeNull();
  });

  it("gates the flows on the scope job, and skips them only on an explicit false", () => {
    const scopeJob = /^ {2}e2e-scope:\n/m.test(workflow);
    expect(scopeJob).toBe(true);
    expect(workflow).toContain("needed: ${{ steps.scope.outputs.needed }}");
    expect(workflow).toContain("node scripts/flows-scope.mjs");
    // The gate itself, read as text because it is text: `needs` alone would let a failed scope job
    // take the flows down with it, and `if:` alone would run them whatever the scope said.
    expect(workflow).toMatch(/^ {4}needs: e2e-scope$/m);
    expect(workflow).toContain("if: always() && needs.e2e-scope.outputs.needed != 'false'");
  });

  it("keeps a crashed scope script a failed step rather than a successful tee", () => {
    // The step's command is a pipeline: `node ... | tee -a "$GITHUB_STEP_SUMMARY"`. A pipeline
    // exits with the status of its last command, and `tee` succeeds whenever it can write, so
    // without `pipefail` a scope script that died still reports a successful step. The suite then
    // sees a green check whose output is empty, which is the shape that reads as clean - and the
    // money reviewer proved it: deleting the line left every case green.
    //
    // Read as text because the workflow is text; the step is found by its id first, so the
    // assertion cannot be satisfied by a `pipefail` in some other job's step.
    const lines = workflow.split("\n");
    const idAt = lines.findIndex((line: string) => /^ {8}id: scope$/.test(line));
    expect(idAt).toBeGreaterThan(-1);
    const runAt = lines.findIndex((line: string, index: number) => index > idAt && /^ {8}run: \|$/.test(line));
    expect(runAt).toBeGreaterThan(idAt);
    const block: string[] = [];
    for (const line of lines.slice(runAt + 1)) {
      if (line.trim() === "") continue;
      if (line.length - line.trimStart().length <= 8) break;
      block.push(line.trim());
    }
    const pipefail = block.indexOf("set -o pipefail");
    const scope = block.findIndex((line: string) => line.startsWith("node scripts/flows-scope.mjs"));
    expect(pipefail).toBeGreaterThan(-1);
    expect(scope).toBeGreaterThan(pipefail);
    expect(block.some((line: string) => line.includes("| tee"))).toBe(true);
  });
});
