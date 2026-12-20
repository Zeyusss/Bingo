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
import os from "node:os";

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

// The body the gate reads is the current one. It used to be the event payload's snapshot, which a
// re-run replays: #2344 was refused twice for naming its previous head's patch-id while the gate
// computed the current one, and nothing in the workflow said the body was the stale input.
describe("the body the gate reads", () => {
  it("is read at check time, not out of the event payload", () => {
    expect(WORKFLOW).toContain('gh pr view "$PR_NUMBER" --json body');
    // The permission the live read needs; without it the API answers 403 and the step fails.
    expect(WORKFLOW).toMatch(/^\s*pull-requests: read\s*$/m);
    // The snapshot line survives only as a comment, so the way back is one line rather than a
    // rewrite. A live line feeding PR_BODY would mean the payload is the source again.
    const live = WORKFLOW.split("\n").filter(
      (line) => /printf '%s' "\$PR_BODY"/.test(line) && !/^\s*#/.test(line),
    );
    expect(live).toEqual([]);
  });

  it("fails the step when the body cannot be read, rather than falling back to the snapshot", () => {
    expect(WORKFLOW).toMatch(/if \[ ! -s \/tmp\/pr-body\.txt \]; then/);
    expect(WORKFLOW).toContain("the pull request body came back empty");
  });

  it("refuses an empty body instead of reading it as no objection", () => {
    // The one failure this fix could have introduced: a read that answers nothing reaching the gate
    // as a body with no verdict line. The gate refuses it, and this proves that rather than
    // assuming it - the empty body is the shape a broken live read produces.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-body-"));
    try {
      const body = path.join(dir, "body.txt");
      const commits = path.join(dir, "commits.txt");
      const sha = "0".repeat(40);
      fs.writeFileSync(body, "");
      fs.writeFileSync(commits, `${sha}\n`);
      const run = spawnSync(
        process.execPath,
        [
          path.join(ROOT, "scripts/pr-verdict-gate.mjs"),
          "--body-file",
          body,
          "--head",
          sha,
          "--base",
          sha,
          "--commits-file",
          commits,
        ],
        { encoding: "utf8" },
      );
      expect(run.status).toBe(1);
      expect(`${run.stdout}${run.stderr}`).toContain("no verdict line in the pull request body");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
