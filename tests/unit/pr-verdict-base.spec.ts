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
  it("reads the base from the pull request now, not out of the event payload", () => {
    // The payload's value is the fallback and nothing more. Reading it as the source is the defect:
    // a re-run replays it, so an event older than the cut's re-parent hands the gate a master the
    // head never had, and the refusal that produces reads as a content mismatch (#3071).
    expect(WORKFLOW).toMatch(/node scripts\/pr-base-sha\.mjs --pr "\$PR_NUMBER" --payload "\$\{BASE_SHA\}"/);
    expect(WORKFLOW).not.toMatch(/git rev-parse "\$\{BASE_SHA\}\^\{commit\}" > \/tmp\/pr-base\.txt/);
  });

  it("fetches that base by sha, so the commit is there on a runner", () => {
    expect(WORKFLOW).toMatch(/git fetch --no-tags origin "\$\{BASE_SHA\}"/);
  });

  it("says which base it used, so a wrong one carries its own evidence", () => {
    const SCRIPT = fs.readFileSync(path.join(ROOT, "scripts/pr-base-sha.mjs"), "utf8");
    expect(SCRIPT).toContain("(read from the pull request now)");
    expect(SCRIPT).toContain("(the event's value");
    expect(WORKFLOW).toContain('echo "base: $(cat /tmp/pr-base.txt)"');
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

// The base the gate is handed, run rather than read. The workflow's shape above says what the step
// asks for; these two cases say what the script does when the pull request answers and when it does
// not, which is the half a reader of the YAML cannot see.
describe("the base the gate is handed", () => {
  const runScript = (answers: string, payload: string, options: { fail?: boolean } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-base-"));
    try {
      const gh = path.join(dir, "gh");
      // A `gh` that answers whatever this case wants, so the case measures the script's decision
      // rather than the network. `fail` makes it exit non-zero with nothing on stdout, which is the
      // shape a missing token or a rate limit has.
      fs.writeFileSync(
        gh,
        options.fail ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\nprintf '%s' "${answers}"\n`,
        { mode: 0o755 },
      );
      const run = spawnSync(process.execPath, [path.join(ROOT, "scripts/pr-base-sha.mjs"), "--pr", "3071", "--payload", payload], {
        encoding: "utf8",
        cwd: ROOT,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
      });
      return { status: run.status, stdout: run.stdout.trim(), stderr: run.stderr };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("takes the pull request's own base when it answers, even though the event carried another", () => {
    // The head's parent, which is what the pull request records now; the event's value is an older
    // master that still resolves here, so a script reading the payload would print that instead.
    const live = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    const older = spawnSync("git", ["rev-parse", "HEAD~1"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    expect(live).toMatch(/^[0-9a-f]{40}$/);
    expect(older).toMatch(/^[0-9a-f]{40}$/);
    const run = runScript(live, older);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(live);
  });

  // The three fallback shapes the review drove by hand. Each is a decision the script makes when the
  // live answer is not usable, and each has to be a case rather than a hand drive: a fallback nobody
  // tests is a fallback that can be removed without anything going red.
  it("falls back to the event's base when the pull request names a commit this clone cannot resolve", () => {
    const payload = spawnSync("git", ["rev-parse", "HEAD~1"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    const run = runScript("1".repeat(40), payload);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(payload);
    // And it says so: the base it printed came from the payload, and the stderr line says which.
    expect(run.stderr).toContain("the event's value");
  });

  it("falls back to the event's base when gh fails outright", () => {
    const payload = spawnSync("git", ["rev-parse", "HEAD~1"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    const run = runScript("", payload, { fail: true });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(payload);
    expect(run.stderr).toContain("could not be read");
    expect(run.stderr).toContain("the event's value");
  });

  it("falls back when gh answers something that is not a sha", () => {
    const payload = spawnSync("git", ["rev-parse", "HEAD~1"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    const run = runScript("main", payload);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(payload);
    expect(run.stderr).toContain("the event's value");
  });

  it("refuses when the payload is not a sha either, and says what it could not read", () => {
    const run = runScript("main", "also-not-a-sha");
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("no base could be established");
    expect(run.stderr).toContain("which is not a sha");
  });

  it("fails when neither the pull request nor the event names a commit this clone has", () => {
    // The case that has to bite: the read answers nothing and the payload names nothing real. The
    // step used to pass on the branch tip here, which is a commit the cut was never measured from.
    const run = runScript("", "0".repeat(40));
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("no base could be established");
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

// A mention is not a signature, and a line that did not parse is not silence. The gate counted the
// words `reviewed-by` and `refused-by` over every line of the body, so a body naming
// `tests/unit/refused-by-two-writers.spec.ts` reported a signature it never wrote; and it collected
// the lines it could not parse into an array nothing ever read, so a real review line carrying a
// scope clause after its fields vanished on a green run. The four cases below are both directions of
// each question, and they are each other's control: a fix that stopped counting a path AND stopped
// reporting a broken line would pass its own case and leave the other shape live.
describe("what counts as a mention of a signature", () => {
  const sha = "0".repeat(40);

  // A body that needs no repository: the gate fails before it reaches the diff.
  const runOn = (body: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-mentions-"));
    try {
      fs.writeFileSync(path.join(dir, "body.txt"), body);
      fs.writeFileSync(path.join(dir, "commits.txt"), `${sha}\n`);
      return spawnSync(
        process.execPath,
        [
          path.join(ROOT, "scripts/pr-verdict-gate.mjs"),
          "--body-file",
          path.join(dir, "body.txt"),
          "--head",
          sha,
          "--base",
          sha,
          "--commits-file",
          path.join(dir, "commits.txt"),
        ],
        { encoding: "utf8" },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  // A body with a real signature needs a real diff, because the gate recomputes the one it is given.
  const withSignature = (body: (repo: { head: string; tree: string }) => string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-mentions-repo-"));
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
    git(["init", "-q"]);
    git(["config", "user.email", "gate@example.test"]);
    git(["config", "user.name", "gate"]);
    fs.writeFileSync(path.join(dir, "f.txt"), "one\n");
    git(["add", "."]);
    git(["commit", "-qm", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    fs.appendFileSync(path.join(dir, "f.txt"), "two\n");
    git(["add", "."]);
    git(["commit", "-qm", "head"]);
    const head = git(["rev-parse", "HEAD"]);
    const tree = git(["rev-parse", "HEAD^{tree}"]);
    fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n`);
    fs.writeFileSync(path.join(dir, "body.txt"), body({ head, tree }));
    const run = spawnSync(
      process.execPath,
      [
        path.join(ROOT, "scripts/pr-verdict-gate.mjs"),
        "--body-file",
        path.join(dir, "body.txt"),
        "--head",
        head,
        "--head-tree",
        tree,
        "--base",
        base,
        "--commits-file",
        path.join(dir, "commits.txt"),
        // One signature in these bodies, and the cases here are about what counts as a mention
        // rather than the count: the gate's default is two, so the fixture says one is enough.
        "--require-signatures",
        "1",
      ],
      { encoding: "utf8" },
    );
    fs.rmSync(dir, { recursive: true, force: true });
    return { run, said: `${run.stdout}${run.stderr}` };
  };

  it("does not read a file path that contains the word as a signature line", () => {
    const run = runOn("The refusal lives in tests/unit/refused-by-two-writers.spec.ts.\n");
    expect(run.status).toBe(1);
    const said = `${run.stdout}${run.stderr}`;
    expect(said).toContain("Nothing in the body says who reviewed which head");
    // the false report, named: the old message told a reader their signature was unreadable
    expect(said).not.toContain('mentions "Reviewed-by"');
  });

  it("still reports a line that starts with the label and cannot be read, and names it", () => {
    const run = runOn("Reviewed-by: tester, head zzz\n");
    expect(run.status).toBe(1);
    const said = `${run.stdout}${run.stderr}`;
    expect(said).toContain("carries nothing this gate can read");
    expect(said).toContain("Line: Reviewed-by: tester, head zzz");
  });

  it("admits a real signature in a body that also names such a path, and says nothing about it", () => {
    // The direction that matters most: tightening what counts must not refuse a body whose signature
    // is real - and the path must not come back as an unreadable line either.
    const { run, said } = withSignature(
      ({ head, tree }) =>
        `Reviewed-by: tester, head ${head}, tree ${tree}\n\nThe refusal lives in tests/unit/refused-by-two-writers.spec.ts.\n`,
    );
    expect(run.status).toBe(0);
    expect(said).toContain("pr verdict: OK");
    expect(said).not.toContain("did not parse");
  });

  it("names a review line that did not parse, on a green run where its signature landed", () => {
    // The other half, measured on #2752: the body carries a real signature and a second review line
    // with a scope clause after its fields. The gate is right to admit the cut - the signature it
    // read is a signature - and wrong to lose the second line, which is a reviewer's attempt that
    // never counted. Before this, only a person comparing names in the OK line against the body
    // noticed it.
    const { run, said } = withSignature(
      ({ head, tree }) =>
        `Reviewed-by: first reviewer, head ${head}, tree ${tree}\n` +
        `Reviewed-by: second reviewer, head ${head}, patch-id ${"a".repeat(40)} scope apps/order-service\n`,
    );
    expect(run.status).toBe(0);
    expect(said).toContain("pr verdict: OK - first reviewer");
    expect(said).toContain("did not parse");
    // named, so a reviewer can fix the trailer rather than hunt for the line
    expect(said).toContain("Reviewed-by: second reviewer");
  });
});

// The base was the one token on a verdict line held to no standard at all: a head or a tree shorter
// than forty characters was refused as itself, and a base was allowed to stay a prefix on the
// argument that the gate resolves it and replays the diff rather than comparing the string. That
// argument does not hold in this tree - the only thing a base is used for is building a diff, and a
// base the gate cannot resolve answers "one of the two diffs could not be read", which is the same
// answer as a diff that differs, after which the line is counted on its head and passes. On #2938 a
// 39-character base typed from memory passed this gate and was caught only by comparing the body
// against the reviewer's comment byte for byte.
describe("the base token on a verdict line", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);

  const runBody = (line: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-base-token-"));
    try {
      fs.writeFileSync(path.join(dir, "body.txt"), `${line}\n`);
      fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n`);
      return spawnSync(
        process.execPath,
        [
          path.join(ROOT, "scripts/pr-verdict-gate.mjs"),
          "--body-file",
          path.join(dir, "body.txt"),
          "--head",
          head,
          "--base",
          base,
          "--commits-file",
          path.join(dir, "commits.txt"),
        ],
        { encoding: "utf8" },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("refuses a base that is not forty characters, as itself", () => {
    const short = "b".repeat(39);
    const run = runBody(`Reviewed-by: CI lane, head ${head}, base ${short}`);
    const said = `${run.stdout}${run.stderr}`;
    expect(run.status).toBe(1);
    expect(said).toContain("not forty characters");
    // Named with the field and the length, so the reader is told the token is short rather than
    // told it names nothing.
    expect(said).toContain(`base ${short} (39 characters)`);
  });

  it("refuses a head that is not forty characters, so the two are one rule", () => {
    const short = "a".repeat(39);
    const run = runBody(`Reviewed-by: CI lane, head ${short}, base ${base}`);
    const said = `${run.stdout}${run.stderr}`;
    expect(run.status).toBe(1);
    expect(said).toContain(`head ${short} (39 characters)`);
  });

  it("refuses a range whose base half is short, because it is the same value", () => {
    // The three spellings arrive at one place: a `base:` field, a `merge-base:` field and the left
    // half of a `range:`. This is the third of them, so a fix that guarded only the field would pass
    // the first two cases and leave this one live.
    const short = "b".repeat(39);
    // The line carries a head as well, because a line naming only a range is refused earlier by the
    // rule that says a range is context and not the thing that was read - so a range-only probe would
    // pass this case without ever reaching the shape rule.
    const run = runBody(`Reviewed-by: CI lane, head ${head}, range ${short}..${head}`);
    const said = `${run.stdout}${run.stderr}`;
    expect(run.status).toBe(1);
    expect(said).toContain(`base ${short} (39 characters)`);
  });

  it("does not refuse a forty-character base for its shape", () => {
    // The control for the shape rule. Without it, a rule that refused every base would pass the
    // three cases above. This line stops further down for a different reason - see the next case -
    // so the assertion is the one this case is about.
    const run = runBody(`Reviewed-by: CI lane, head ${head}, base ${base}`);
    const said = `${run.stdout}${run.stderr}`;
    expect(said).not.toContain("not forty characters");
  });

  it("stops, rather than refusing, when a forty-character base names no commit", () => {
    // A shape that is right and a token that resolves to nothing are different answers, and the gate
    // already has the word for the second: exit 2, "cannot compare", which sends a reader to the line
    // rather than to the cut. A base the clone cannot resolve is not a diff that differs - the
    // content may be exactly what was reviewed - so this must not be exit 1.
    const run = runBody(`Reviewed-by: CI lane, head ${head}, base ${base}`);
    const said = `${run.stdout}${run.stderr}`;
    expect(run.status).toBe(2);
    expect(said).toContain("STOPPED");
    expect(said).toContain("a verdict line names a base this checkout does not have");
    expect(said).toContain(`base ${base}`);
  });

  it("does not stop when the base is a commit this clone has", () => {
    // The control for the resolution rule. Without it, a rule that stopped on every base would pass
    // the case above and block every correct line.
    const real = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
    expect(real).toMatch(/^[0-9a-f]{40}$/);
    const run = runBody(`Reviewed-by: CI lane, head ${head}, base ${real}`);
    const said = `${run.stdout}${run.stderr}`;
    expect(said).not.toContain("STOPPED");
  });
});
