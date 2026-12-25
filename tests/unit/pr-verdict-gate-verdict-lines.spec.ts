/**
 * The verdict gate answers about LINES, and what a reader needs is an answer about VERDICTS.
 *
 * Two defects, and they are the same defect stated twice. Over-reporting: the mentions count
 * matched the bare words `reviewed-by|refused-by` anywhere in a line, so a body naming
 * `cancel-refused-by-refund-on-record.spec.ts` was told it mentioned "Reviewed-by" on lines that do
 * not parse - a malformed signature that does not exist. Under-reporting: `unreadable` was collected
 * and never read again, so a body with two `Reviewed-by:` lines where one did not parse printed OK,
 * named the one that parsed, and said nothing about the other.
 *
 * Both defects are exit 0, which is why a case that only checks the exit code cannot see either of
 * them. The cases below read the gate's own words.
 *
 * The two are each other's control: one is a line that should not be counted and is, the other a
 * line that should parse and does not.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.join(__dirname, "../..");
const GATE = path.join(ROOT, "scripts/pr-verdict-gate.mjs");

const git = (cwd: string, args: string[]): string =>
  spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

const repo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-lines-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "gate@example.test"]);
  git(dir, ["config", "user.name", "gate"]);
  fs.writeFileSync(path.join(dir, "f.txt"), "one\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  fs.appendFileSync(path.join(dir, "f.txt"), "two\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "head"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  const patchId = spawnSync("sh", ["-c", `git diff ${base}...${head} | git patch-id --stable | cut -d" " -f1`], {
    cwd: dir,
    encoding: "utf8",
  }).stdout.trim();
  fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n`);
  return { dir, base, head, patchId };
};

const runGate = (dir: string, body: string, extra: string[] = []) => {
  fs.writeFileSync(path.join(dir, "body.txt"), body);
  return spawnSync(
    process.execPath,
    [
      GATE,
      "--body-file",
      path.join(dir, "body.txt"),
      "--head",
      git(dir, ["rev-parse", "HEAD"]),
      "--commits-file",
      path.join(dir, "commits.txt"),
      "--base",
      git(dir, ["rev-parse", "HEAD~1"]),
      ...extra,
    ],
    { cwd: dir, encoding: "utf8" },
  );
};

describe("a line that should not be counted, and is", () => {
  it("does not read a spec filename as a signature", () => {
    // The measured body: it names tests/unit/cancel-refused-by-refund-on-record.spec.ts, carries no
    // verdict line, and was told it "mentions Reviewed-by on 2 line(s) ... but none of them reads
    // Reviewed-by: <name>, head <sha>". A reader goes looking for a malformed signature and there
    // is none; the only signature-shaped thing on the line is a file's name.
    const { dir } = repo();
    const result = runGate(
      dir,
      "## What changed\n\n- tests/unit/cancel-refused-by-refund-on-record.spec.ts now covers the door.\n",
    );

    expect(result.status).toBe(1);
    // The ordinary message, because there is no signature here to warn about.
    expect(result.stderr).toContain("Nothing in the body says who reviewed which head");
    expect(result.stderr).not.toContain("mentions \"Reviewed-by\"");
  });
});

describe("a line that should parse, and does not", () => {
  it("names every review line it read, including the one it could not parse", () => {
    // The row's own shape: a bare signature beside one that carries a scope clause after the
    // patch-id. The clause is a rule violation, and the gate should say so rather than print OK and
    // let the second line vanish - which is what it did at 9a6d73d9, at exit 0.
    const { dir, base, head, patchId } = repo();
    const good = `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}`;
    const scoped =
      `Reviewed-by: money and security reviewer 2, head ${head}, patch-id ${patchId} over ${base}` +
      " - CI green at this head. Scope: the money readers";
    const result = runGate(dir, `${good}\n${scoped}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
    // The line that counted, and the one that did not, both named.
    expect(result.stdout).toContain("the body carries 2 review line(s)");
    expect(result.stdout).toMatch(/COUNTED - counted, as a verdict from independent-reviewer/);
    expect(result.stdout).toContain("NOT COUNTED - unreadable, so not a signature this gate can check");
    expect(result.stdout).toContain("money and security reviewer 2");
  });

  it("does not silently drop the unparsed line when the cut requires two signatures", () => {
    // The flag is the procedure that matters tonight - it defaults to 1, so a two-signature cut gated
    // with no flag asks for less than it needs - and even at 2 the ignored line used to vanish from
    // the success path.
    const { dir, base, head, patchId } = repo();
    const good = `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}`;
    const second = `Reviewed-by: money and security reviewer 2, head ${head}, patch-id ${patchId}`;
    // Not a parenthetical: a note after the fields is read and still signs, which is a rule of its
    // own. This is the shape that does not parse - words after the patch-id field.
    const scoped = `Reviewed-by: third reviewer, head ${head}, patch-id ${patchId} over ${base}`;
    const result = runGate(dir, `${good}\n${second}\n${scoped}\n`, ["--require-signatures", "2"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 distinct reviewer(s) signed");
    expect(result.stdout).toContain("the body carries 3 review line(s)");
    expect(result.stdout).toContain("third reviewer");
    expect(result.stdout).toContain("NOT COUNTED");
  });
});
