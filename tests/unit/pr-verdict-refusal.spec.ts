/**
 * A refusal has to block, and a money cut needs the signatures it is supposed to have.
 *
 * Until this, the verdict gate recomputed a patch-id and passed on a single signature. The word
 * "refused" appeared in that script only in its own prose. On 2026-12-17 four refusals reached the
 * merge lane as messages and none reached a pull request body, and nothing refused landed only
 * because a person chose to hold each one - the gate never saw an objection.
 *
 * The cases below build a real repository rather than a fixture, because the thing under test is
 * the gate's own arithmetic plus its reading of the body: a body that carries one signature and one
 * refusal on the same patch-id must not pass, and the same body without the refusal must.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-refusal-"));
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
  const patchId = git(dir, ["diff", `${base}...${head}`]).length
    ? spawnSync("sh", ["-c", `git diff ${base}...${head} | git patch-id --stable | cut -d" " -f1`], {
        cwd: dir,
        encoding: "utf8",
      }).stdout.trim()
    : "";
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

describe("the verdict gate and a refusal", () => {
  it("does not land a cut that is signed and refused on the same patch-id", () => {
    const { dir, patchId } = repo();
    const result = runGate(
      dir,
      `Reviewed-by: independent-reviewer, patch-id ${patchId}\n` +
        `Refused-by: money and security reviewer 2, patch-id ${patchId}\n`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a reviewer refused this cut's patch-id");
    // The refusal has to name itself in the output, or the reader cannot tell which objection held.
    expect(result.stderr).toContain(`Refused-by: money and security reviewer 2, patch-id ${patchId}`);
  });

  it("lands the same cut when the refusal is not on this patch-id", () => {
    const { dir, base, head, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runGate(
      dir,
      `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}\n` +
        `Refused-by: money and security reviewer 2, patch-id ${other}\n`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });

  it("requires the signatures a cut declares, not any one verdict line", () => {
    const { dir, base, head, patchId } = repo();
    const body = `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}\n`;

    expect(runGate(dir, body).status).toBe(0);
    const two = runGate(dir, body, ["--require-signatures", "2"]);
    expect(two.status).toBe(1);
    expect(two.stderr).toContain("fewer signatures than this cut requires");
  });

  it("sees a refusal that carries its reason, which is how every refusal is written", () => {
    // The pattern was anchored on the id, so a refusal naming its defect in a trailing clause read
    // as no refusal at all - and the gate landed a cut that a reviewer had refused. The clause is
    // the whole value of a refusal, so the pattern allows it.
    const { dir, patchId } = repo();
    const result = runGate(
      dir,
      `Reviewed-by: independent-reviewer, patch-id ${patchId}\n` +
        `Refused-by: money and security reviewer 2, patch-id ${patchId} (the door prices before the round trip, orders.ts:7770)\n`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a reviewer refused this cut's patch-id");
    expect(result.stderr).toContain("orders.ts:7770");
  });

  it("counts a refusal as a line about a review rather than reporting none", () => {
    // The mentions counter read only "Reviewed-by", so a body whose only review line was a refusal
    // reported zero and the gate said nothing in the body said who reviewed which head - while the
    // body said a reviewer had refused it.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runGate(dir, `Refused-by: money and security reviewer 2, patch-id ${other} (a reason)\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("Nothing in the body says who reviewed which head");
    expect(result.stderr).toContain("1 line(s)");
  });

  it("counts two patch-id lines by two reviewers as two signatures", () => {
    // The patch-id arm was a find, so only the first line was ever counted and a money cut declared
    // with --require-signatures 2 could never pass in the shape the lanes write. The requirement has
    // to be satisfiable, or the block gets worked around by editing a line.
    const { dir, base, head, patchId } = repo();
    const body =
      `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}\n` +
      `Reviewed-by: money and security reviewer 2, patch-id ${patchId}, range ${base}..${head}\n`;

    const result = runGate(dir, body, ["--require-signatures", "2"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("independent-reviewer");
    expect(result.stdout).toContain("money and security reviewer 2");
  });

  it("refuses a verdict that names only a patch-id, and does not offer one as an identity", () => {
    // The patch-id is compared on the refusal side and recorded on the verdict side, and an earlier
    // header said the opposite - so a lane wrote `tree ..., patch-id ...` lines, the gate computed
    // that exact id, printed it, and refused anyway. Four reissues on 2026-12-24 came from the
    // sentence rather than from the code.
    //
    // The case pins the property rather than the wording: a patch-id-only line is refused, and the
    // refusal does not claim a patch-id would have been accepted. A future tidy-up may reword the
    // message freely; it cannot re-add the false claim without reding here.
    const { dir, patchId } = repo();
    const result = runGate(dir, `Reviewed-by: independent-reviewer, patch-id ${patchId}\n`);

    // Stopped rather than signed: the gate refuses a patch-id-only line before it reaches the
    // identity check, and says the id cannot be compared. That is the true statement, and the case
    // holds the gate to it - a message that offers a patch-id as something a verdict may name is
    // what sent four reissues after a lane that believed it.
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("cannot compare it");
    expect(result.stderr).toContain("range <base>..<head>");
    expect(result.stderr).not.toContain("nor the cut's patch-id");
    expect(result.stderr).not.toMatch(/patch-id could not be checked either/);
  });

  it("still refuses that same two-signature body when it carries a refusal", () => {
    // The refusal outranks the signatures however many there are, which is the dangerous case from
    // tonight: a cut that is refused and signed is refused.
    const { dir, patchId } = repo();
    const body =
      `Reviewed-by: independent-reviewer, patch-id ${patchId}\n` +
      `Reviewed-by: money and security reviewer 2, patch-id ${patchId}\n` +
      `Refused-by: independent-reviewer, patch-id ${patchId} (the door prices before the round trip)\n`;

    const result = runGate(dir, body, ["--require-signatures", "2"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a reviewer refused this cut's patch-id");
  });
});
