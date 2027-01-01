// A range the gate could not read and a range it read and found different were one message until this
// file existed. Row todo-01MB4AE96J9FPWJND1BYJJBEWD: twice in one night a `head <sha>, base <sha>`
// line stopped surviving a branch move, and the answer it got - "the diff being merged is not the diff
// this verdict names" - is a finding about content, so the lane reading it concludes its cut is wrong.
// The base already had the separation ("a verdict line names a base this checkout does not have"); the
// head did not, and that asymmetry is the whole defect. Both directions are cases here, because a fix
// that routed every mismatch into "cannot read" would be the same defect mirrored.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(__dirname, "../..");
const GATE = path.join(ROOT, "scripts/pr-verdict-gate.mjs");

// A repository with a base commit and a head commit, the head named in the commit list, and a body
// carrying one review line. The gate resolves commits with git in its working directory, so the run
// happens inside the fixture rather than in this checkout.
const run = (body: (repo: { base: string; head: string; tree: string }) => string, extraCommits: string[] = []) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-range-"));
  const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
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
  fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n${extraCommits.join("\n")}${extraCommits.length ? "\n" : ""}`);
  fs.writeFileSync(path.join(dir, "body.txt"), body({ base, head, tree }));
  const result = spawnSync(
    process.execPath,
    [
      GATE,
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
      "--require-signatures",
      "1",
    ],
    { cwd: dir, encoding: "utf8" },
  );
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: result.status, said: `${result.stdout}${result.stderr}` };
};

// A forty-character sha no checkout holds: the shape of a head a force-push removed, which is exactly
// the state the doc's own paragraph says the pair cannot survive.
const GONE = "a".repeat(40);

describe("a verdict line naming a range this checkout cannot read", () => {
  it("stops with the head it cannot find, rather than reporting the diff as different", () => {
    const { status, said } = run(({ base }) => `Reviewed-by: tester, head ${GONE}, base ${base}\n`);
    expect(status).toBe(2);
    expect(said).toContain("a verdict line names a head this checkout does not have");
    expect(said).toContain(`head ${GONE}`);
    // Not a finding about the cut, and said so: the content may be exactly what was reviewed.
    expect(said).toContain("This is not a finding about the cut");
    // The message that reads as a content finding must be gone from this path.
    expect(said).not.toContain("the diff being merged is not the diff this verdict names");
    expect(said).not.toContain("one of the two diffs could not be read");
  });

  it("still fails a range it read and found different as a different diff, not as an unreadable one", () => {
    // The other side. The signed head is present and its diff is not the one being merged, so the
    // answer is about content and has to stay about content.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-range-differs-"));
    const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
    git(["init", "-q"]);
    git(["config", "user.email", "gate@example.test"]);
    git(["config", "user.name", "gate"]);
    fs.writeFileSync(path.join(dir, "f.txt"), "one\n");
    git(["add", "."]);
    git(["commit", "-qm", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    fs.appendFileSync(path.join(dir, "f.txt"), "two\n");
    git(["add", "."]);
    git(["commit", "-qm", "signed"]);
    const signed = git(["rev-parse", "HEAD"]);
    fs.appendFileSync(path.join(dir, "f.txt"), "three\n");
    git(["add", "."]);
    git(["commit", "-qm", "head"]);
    const head = git(["rev-parse", "HEAD"]);
    const tree = git(["rev-parse", "HEAD^{tree}"]);
    fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n${signed}\n`);
    fs.writeFileSync(path.join(dir, "body.txt"), `Reviewed-by: tester, head ${signed}, base ${base}\n`);
    const result = spawnSync(
      process.execPath,
      [
        GATE,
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
        "--require-signatures",
        "1",
      ],
      { cwd: dir, encoding: "utf8" },
    );
    fs.rmSync(dir, { recursive: true, force: true });
    const said = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(1);
    expect(said).toContain("the diff being merged is not the diff this verdict names");
    expect(said).not.toContain("a verdict line names a head this checkout does not have");
    // This refusal is the one that tells a lane why a line it believed was right is refused, so the
    // comparison it names has to be the one the code runs - including the code beside the lines.
    expect(said).toContain("with the code they sit beside and no line numbers");
  });

  it("leaves a line that names no head with the answer it has now", () => {
    // The new stop must not swallow a partial line: a base on its own is still refused by name, so a
    // lane is told to write a head rather than told its head cannot be found.
    const { status, said } = run(({ base }) => `Reviewed-by: tester, base ${base}\n`);
    expect(status).toBe(1);
    expect(said).toContain("a review line names only a base or a range");
    expect(said).not.toContain("a verdict line names a head this checkout does not have");
  });
});
