// The verdict gate's base has to be the commit the pull request was based on, not the branch
// tip. On a merged pull request a rebase merge has already moved the tip onto the head, and a
// gate reading the tip then measures a commit against itself: #1765 at 13:43 had a correct body,
// both lines parsed, and nothing to recompute, so a correct verdict was refused as unreadable -
// and the moment a body needs auditing is exactly the moment that happens.
//
// The workflow is read here rather than a fixture, so deleting the recorded base fails the first
// case rather than leaving a green suite about a file nobody runs.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.join(__dirname, "../..");
const WORKFLOW = fs.readFileSync(path.join(ROOT, ".github/workflows/pr-verdict.yml"), "utf8");
const GATE = fs.readFileSync(path.join(ROOT, "scripts/pr-verdict-gate.mjs"), "utf8");

describe("the verdict gate's base", () => {
  it("takes the base recorded on the pull request, not the branch tip", () => {
    expect(WORKFLOW).toContain("github.event.pull_request.base.sha");
    expect(WORKFLOW).toMatch(/git rev-parse "\$\{BASE_SHA\}\^\{commit\}" > \/tmp\/pr-base\.txt/);
  });

  it("fetches that base by sha, so the commit is there on a runner", () => {
    expect(WORKFLOW).toMatch(/git fetch --no-tags origin "\$\{BASE_SHA\}"/);
  });

  it("says which base it used, so a wrong one carries its own evidence", () => {
    expect(WORKFLOW).toContain("(recorded on the pull request)");
    expect(WORKFLOW).toContain("(the branch tip");
  });

  it("hands the gate that base and a commit list counted from it", () => {
    expect(WORKFLOW).toContain('--base "$(cat /tmp/pr-base.txt)"');
    expect(WORKFLOW).toMatch(/git rev-list "\$\(cat \/tmp\/pr-base\.txt\)"\.\.refs\/remotes\/origin\/pr-head/);
  });

  it("every run block in the workflow is shell that parses", () => {
    // Nothing else checks the workflow's shell. A malformed run block passes every case above and
    // fails on a runner, which makes it a check someone did once rather than a gate - and this is
    // the file whose whole job is to fail the pull request rather than the person.
    //
    // bash -n parses, it does not run. A missing bracket, an unclosed if or a bad heredoc fails
    // here; a runtime error - an unset variable under set -u, a command that does not exist, a
    // test expression missing its ] - passes. That is the right scope for a gate on a workflow,
    // because the runner is where a workflow runs, but it is a narrow one and it should not be
    // read as "the shell works": green here means the shell parses.
    const lines = WORKFLOW.split("\n");
    const blocks: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (!/^\s*run:\s*\|\s*$/.test(lines[index])) continue;
      const indent = /^(\s*)/.exec(lines[index])?.[1].length ?? 0;
      const body: string[] = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        const line = lines[next];
        if (line.trim() !== "" && (/^(\s*)/.exec(line)?.[1].length ?? 0) <= indent) break;
        body.push(line);
      }
      blocks.push(body.join("\n"));
    }
    // The premise: there are run blocks to check, so an empty list cannot pass this case.
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      const parsed = spawnSync("bash", ["-n"], { input: block, encoding: "utf8" });
      expect(`${parsed.status}: ${parsed.stderr}`).toBe("0: ");
    }
  });

  it("refuses a base that is the head by name, rather than reporting an empty diff", () => {
    // The gate's own refusal, so a reader is sent to the base rather than to the verdict.
    expect(GATE).toContain("the base and the head are the same commit");
    expect(GATE).toContain("rebase merge");
  });
});
