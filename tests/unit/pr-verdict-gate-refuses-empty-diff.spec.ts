// The verdict gate is the control that refuses a pull request whose body carries no verdict for
// the content being landed. It caught a real mistake on 2026-12-15: a replay was built from a
// worktree that still held the previous landing's tree, the patch never applied, and the commit
// that came out was empty - the same tree as its parent. The gate refused it because there was no
// patch-id to recompute, and that refusal is the reason a wrong commit never reached master.
//
// A control that has saved us once is worth pinning, because the next person to touch it will not
// know it did. Both directions are asserted here: the empty commit must be refused, and a real cut
// whose patch-id matches the body must pass. The second case is not optional - a gate that refused
// everything would satisfy the first one, which is the same vacuity we remove from the rest of the
// suite.
//
// It runs the gate as a subprocess rather than importing it, because the exit code is what the
// landing procedure depends on. Importing would test a function nobody calls.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const gate = path.resolve(__dirname, "../../scripts/pr-verdict-gate.mjs");
const fabricated = "1111111111111111111111111111111111111111";

const git = (cwd: string, args: string[], input?: string): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  }).trim();

const patchIdOf = (cwd: string, base: string, head: string): string => {
  const diff = execFileSync("git", ["diff", base, head], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = execFileSync("git", ["patch-id", "--stable"], {
    cwd,
    encoding: "utf8",
    input: diff,
  }).trim();
  return out.split(/\s+/)[0] ?? "";
};

const scratchRepo = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "verdict-gate-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "gate-spec@example.invalid"]);
  git(dir, ["config", "user.name", "Gate Spec"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(dir, "file.txt"), "one\n");
  git(dir, ["add", "file.txt"]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return dir;
};

const runGate = (
  cwd: string,
  bodyFile: string,
  head: string,
  base: string,
  commitsFile: string
) => {
  const headTree = git(cwd, ["rev-parse", `${head}^{tree}`]);
  return spawnSync(
    process.execPath,
    [
      gate,
      "--body-file",
      bodyFile,
      "--head",
      head,
      "--head-tree",
      headTree,
      "--base",
      base,
      "--commits-file",
      commitsFile,
      // The cases in this file are about the empty-diff refusal, not the signature count: one
      // signature is enough here, so the fixture says so rather than relying on a default of one.
      "--require-signatures",
      "1",
    ],
    { cwd, encoding: "utf8" }
  );
};

const writeBody = (dir: string, line: string): string => {
  const file = path.join(dir, "body.txt");
  writeFileSync(file, `${line}\n`);
  return file;
};

const writeCommits = (dir: string, shas: string[]): string => {
  const file = path.join(dir, "commits.txt");
  writeFileSync(file, `${shas.join("\n")}\n`);
  return file;
};

describe("the verdict gate", () => {
  it("refuses a commit with no patch-id to recompute, which is what caught the empty replay", () => {
    const dir = scratchRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    // The empty commit: the same tree as its parent, which is what a replay built from a dirty
    // worktree produced. It has no diff, so it has no patch-id, so no verdict about it can be
    // checked.
    const empty = git(dir, [
      "commit-tree",
      git(dir, ["rev-parse", `${base}^{tree}`]),
      "-p",
      base,
      "-m",
      "empty commit",
    ]);
    const bodyFile = writeBody(
      dir,
      `Reviewed-by: independent-reviewer, patch-id ${fabricated}, range ${base}..${empty}`,
    );
    const commitsFile = writeCommits(dir, [empty]);

    const result = runGate(dir, bodyFile, empty, base, commitsFile);

    expect(result.status).not.toBe(0);
    // The message no longer offers a patch-id as an identity, because the gate never compared one
    // on the verdict side: it says which fields would have admitted the line instead.
    expect(result.stderr).toContain("neither the head nor its tree");
    expect(result.stderr).not.toContain("nor the cut's patch-id");
    // An empty commit has no diff, so no line about it can name the cut it lands.
    expect(result.stderr).not.toContain("pr verdict: OK");
  });

  it("passes a one-commit cut whose body names the range the gate reads, and records the patch-id", () => {
    const dir = scratchRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(path.join(dir, "file.txt"), "one\ntwo\n");
    git(dir, ["add", "file.txt"]);
    git(dir, ["commit", "-q", "-m", "the cut"]);
    const head = git(dir, ["rev-parse", "HEAD"]);
    const patchId = patchIdOf(dir, base, head);
    expect(patchId).toMatch(/^[0-9a-f]{40}$/);

    const bodyFile = writeBody(
      dir,
      `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}`,
    );
    const commitsFile = writeCommits(dir, [head]);

    const result = runGate(dir, bodyFile, head, base, commitsFile);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });

  it("prints the patch-id of the diff it compared, so the number in the message is a fact about the cut", () => {
    // The gate records a body's patch-id rather than comparing it, and a message that printed only
    // the recorded id read as though the gate had checked it: a body naming forty ones passed and
    // the output repeated the forty ones. The number a reader takes as a fact about the cut has to
    // be the one computed from the diff that was compared.
    //
    // That body now fails instead of passing: an id on a line is compared whenever it is there,
    // whatever else the line names (row 01MB3G9NNTZ), so the fabricated id beside a matching range
    // is refused and the refusal prints the id this gate computed. The point of the case is
    // unchanged - the number in the message is a fact about the cut - and it is now asserted on the
    // refusal rather than on a green line.
    const dir = scratchRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(path.join(dir, "file.txt"), "one\ntwo\n");
    git(dir, ["add", "file.txt"]);
    git(dir, ["commit", "-q", "-m", "the cut"]);
    const head = git(dir, ["rev-parse", "HEAD"]);
    const patchId = patchIdOf(dir, base, head);

    const bodyFile = writeBody(
      dir,
      `Reviewed-by: independent-reviewer, patch-id ${fabricated}, range ${base}..${head}`,
    );
    const commitsFile = writeCommits(dir, [head]);

    const result = runGate(dir, bodyFile, head, base, commitsFile);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("names a patch-id that is not the diff being merged");
    expect(result.stderr).toContain(`The diff being merged has patch-id ${patchId}`);
    // The refusal names the id the line carried as well as the one the gate computed, so a reader can
    // see both numbers rather than being told only that they disagree.
    expect(result.stderr).toContain(fabricated);
  });
});
