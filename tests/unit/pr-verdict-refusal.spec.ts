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

const runGate = (dir: string, body: string, extra: string[] = [], env: Record<string, string> = {}) => {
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
    { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } },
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
        `Refused-by: money and security reviewer 2, patch-id ${other}\n` +
        `Superseded: patch-id ${other}\n`,
      // One reviewer in this body, and the case is about the refusal rather than the count: the
      // gate's default is two, so a case that means "one is enough here" has to say so.
      ["--require-signatures", "1"],
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });

  it("requires the signatures a cut declares, not any one verdict line", () => {
    const { dir, base, head, patchId } = repo();
    const body = `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}\n`;

    expect(runGate(dir, body, ["--require-signatures", "1"]).status).toBe(0);
    const two = runGate(dir, body, ["--require-signatures", "2"]);
    expect(two.status).toBe(1);
    expect(two.stderr).toContain("fewer signatures than this cut requires");
  });

  it("does not let the environment lower the count a cut requires", () => {
    // `PR_REQUIRE_SIGNATURES` is inherited state. A value left in a shell by another command reached
    // this gate with nobody having decided it, and it was read as the count itself, so one signature
    // landed a cut the protocol asks two for. The flag stays a caller stating a count for this run -
    // which is what lets a case drive one signature through the gate at all - and the environment may
    // raise the count and not lower it.
    const { dir, base, head, patchId } = repo();
    const body = `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}\n`;

    const lowered = runGate(dir, body, [], { PR_REQUIRE_SIGNATURES: "1" });
    expect(lowered.status).toBe(1);
    expect(lowered.stderr).toContain("fewer signatures than this cut requires");
    // Said out loud, so a caller who meant one signature learns what the run actually checked.
    expect(lowered.stderr).toContain("below the 2 this gate requires");

    expect(runGate(dir, body, ["--require-signatures", "1"]).status).toBe(0);
  });

  it("lets the environment raise the count", () => {
    // The other direction, so the clamp is a floor and not a rewrite of every value: two signatures
    // and an environment asking for three is a cut that does not land yet.
    const { dir, base, head, patchId } = repo();
    const body =
      `Reviewed-by: independent-reviewer, patch-id ${patchId}, range ${base}..${head}\n` +
      `Reviewed-by: money and security reviewer 2, patch-id ${patchId}, range ${base}..${head}\n`;

    const raised = runGate(dir, body, [], { PR_REQUIRE_SIGNATURES: "3" });
    expect(raised.status).toBe(1);
    expect(raised.stderr).toContain("--require-signatures 3");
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

  it("admits a verdict that names only the diff's patch-id, and refuses one that names another", () => {
    // The patch-id is the claim that survives a commit added on top whose diff nobody read: #2998 was
    // one file of test on a signed cut, which moved the head and the tree and left the change the
    // reviewers read exactly as it was. A line naming only that id is therefore admitted - the gate
    // compares it, whole, to the id it computes - and a line naming a different id is refused by name
    // with the id it computed, rather than stopped as uncheckable.
    //
    // This replaces a case that pinned the opposite, and the reason it existed is kept: a message that
    // offers a patch-id as something a verdict may name is only safe once the gate really compares it,
    // so the case holds both halves - the admission and the refusal.
    const { dir, patchId } = repo();
    const admitted = runGate(dir, `Reviewed-by: independent-reviewer, patch-id ${patchId}\n`, ["--require-signatures", "1"]);
    expect(admitted.status).toBe(0);
    expect(admitted.stdout).toContain("reviewed the diff whose patch-id is");

    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const refused = runGate(dir, `Reviewed-by: independent-reviewer, patch-id ${other}\n`, ["--require-signatures", "1"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("not the diff being merged");
    expect(refused.stderr).toContain(patchId);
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

  // A refusal says what it is about: `for: diff` names the content the reviewer examined and blocks
  // while the cut's patch-id is unchanged, and `for: subject` names the commit message and blocks
  // while that message is unchanged. Without the field a refusal naming a patch-id blocked a cut that
  // had been repaired in a way the patch-id cannot see - #2605 was refused for a subject with no pull
  // number, amended, and the tree and patch-id did not move. The body could not record the refusal
  // honestly, because recording it made the repaired cut unlandable.
  const amended = (dir: string, subject: string) => {
    git(dir, ["commit", "-q", "--amend", "-m", subject]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  const rangeLine = (dir: string) => {
    const head = git(dir, ["rev-parse", "HEAD"]);
    const base = git(dir, ["rev-parse", "HEAD~1"]);
    return `Reviewed-by: independent-reviewer, head ${head}, range ${base}..${head}`;
  };

  it("blocks on a `for: diff` refusal while the patch-id it names is the one being merged", () => {
    const { dir, patchId } = repo();
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` + `Refused-by: money and security reviewer 2, patch-id ${patchId}, for: diff (the door prices before the round trip)\n`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a reviewer refused this cut's patch-id");
    expect(result.stderr).toContain("This refusal is about the diff");
  });

  it("clears a `for: diff` refusal when the cut's patch-id has moved", () => {
    // The same cut, re-cut: one more line of content moves the patch-id, so the reviewer's objection
    // is to something that is no longer being merged.
    const { dir, patchId } = repo();
    fs.appendFileSync(path.join(dir, "f.txt"), "three\n");
    git(dir, ["add", "."]);
    amended(dir, "head again");

    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` +
        `Refused-by: money and security reviewer 2, patch-id ${patchId}, for: diff (the door prices before the round trip)\n` +
        `Superseded: patch-id ${patchId}\n`,
      ["--require-signatures", "1"],
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });

  it("blocks on a `for: subject` refusal while the commit message is unchanged, even though the head moved", () => {
    // The head this refusal names is not the head being merged, so the head arm cannot catch it. The
    // subject is what it objected to, and the subject is the same - so it still blocks. Without the
    // field this line would have been cleared by the amend alone.
    const { dir } = repo();
    const refusedHead = git(dir, ["rev-parse", "HEAD"]);
    fs.appendFileSync(path.join(dir, "f.txt"), "three\n");
    git(dir, ["add", "."]);
    amended(dir, "head");

    const result = runGate(dir, `${rangeLine(dir)}\n` + `Refused-by: independent-reviewer, head ${refusedHead}, for: subject (the subject carries no pull number)\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a reviewer refused this head");
    expect(result.stderr).toContain("the message it named");
  });

  it("clears a `for: subject` refusal once the subject is amended, without claiming the refusal was void", () => {
    // #2605's shape: the objection was to the commit subject, and the amend fixed exactly that while
    // the tree and the patch-id stayed put. The refusal keeps standing in the body as the record, and
    // the log says which message it named and which message is being merged.
    const { dir } = repo();
    const refusedHead = git(dir, ["rev-parse", "HEAD"]);
    amended(dir, "head (#2605)");

    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` +
        `Refused-by: independent-reviewer, head ${refusedHead}, for: subject (the subject carries no pull number)\n` +
        `Superseded: head ${refusedHead}\n`,
      ["--require-signatures", "1"],
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
    expect(result.stdout).toContain("was about the commit subject, and the subject has since changed");
    expect(result.stdout).toContain('it named "head", the head being merged says "head (#2605)"');
  });

  it("refuses the same three bodies when the clearing line is missing, naming what is unaccounted", () => {
    // The other half of the contract: a refusal about an earlier head or an earlier id is accounted
    // for by a `Superseded:` line, and without one the gate stops rather than dropping it. Each of
    // these three bodies passes with the line - the three cases above - and refuses without it.
    const moved = repo();
    const other = moved.patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const offPatch = runGate(
      moved.dir,
      `Reviewed-by: independent-reviewer, patch-id ${moved.patchId}, range ${moved.base}..${moved.head}\n` +
        `Refused-by: money and security reviewer 2, patch-id ${other}\n`,
      ["--require-signatures", "1"],
    );
    expect(offPatch.status).toBe(1);
    expect(offPatch.stderr).toContain("names something that is not this cut");
    expect(offPatch.stderr).toContain(other);

    const recut = repo();
    const beforeRecut = recut.patchId;
    fs.appendFileSync(path.join(recut.dir, "f.txt"), "three\n");
    git(recut.dir, ["add", "."]);
    amended(recut.dir, "head again");
    const staleRefusal = runGate(
      recut.dir,
      `${rangeLine(recut.dir)}\n` + `Refused-by: money and security reviewer 2, patch-id ${beforeRecut}, for: diff (the door prices before the round trip)\n`,
      ["--require-signatures", "1"],
    );
    expect(staleRefusal.status).toBe(1);
    expect(staleRefusal.stderr).toContain("names something that is not this cut");
    expect(staleRefusal.stderr).toContain(beforeRecut);

    const amendedSubject = repo();
    const headBeforeAmend = git(amendedSubject.dir, ["rev-parse", "HEAD"]);
    amended(amendedSubject.dir, "head (#2605)");
    const staleSubject = runGate(
      amendedSubject.dir,
      `${rangeLine(amendedSubject.dir)}\n` + `Refused-by: independent-reviewer, head ${headBeforeAmend}, for: subject (the subject carries no pull number)\n`,
      ["--require-signatures", "1"],
    );
    expect(staleSubject.status).toBe(1);
    expect(staleSubject.stderr).toContain("names something that is not this cut");
    expect(staleSubject.stderr).toContain(headBeforeAmend);
  });

  it("clears a refusal only under the field word it named, never by value alone", () => {
    // A clearing that matched the value alone made the word decorative: a refusal about a commit
    // could be answered by a line claiming a diff was superseded, and the body then read as an
    // answer that was never given.
    const { dir, patchId } = repo();
    // The refusal names another diff, so it is not this cut's; the clearing names the same value
    // under `head`, which is not the word the refusal used.
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` +
        `Refused-by: money and security reviewer 2, patch-id ${other}\n` +
        `Superseded: head ${other}\n`,
      ["--require-signatures", "1"],
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("names something that is not this cut");
  });

  it("reads a refusal with no `for:` exactly as it did before the field existed", () => {
    // The additive case: every refusal already in a body has no field, so the absent field has to
    // mean what the gate did before - blocks while the patch-id it names is the one being merged.
    // Without this the change is not additive and the two open cuts that carry refusals become
    // ambiguous.
    const { dir, patchId } = repo();
    const result = runGate(dir, `${rangeLine(dir)}\n` + `Refused-by: independent-reviewer, patch-id ${patchId} (the door prices before the round trip)\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a reviewer refused this cut's patch-id");
    expect(result.stderr).toContain("This refusal is about the diff");
  });

  it("stops on a `for: subject` refusal that names no commit, because the subject cannot be recovered from a patch-id", () => {
    // A patch-id hashes the change and not the message. Treating this line as blocking would be
    // wrong the moment the subject was fixed; treating it as cleared would let a refusal naming the
    // exact content through. It stops and says what to write instead.
    const { dir, patchId } = repo();
    const result = runGate(dir, `${rangeLine(dir)}\n` + `Refused-by: independent-reviewer, patch-id ${patchId}, for: subject (the subject carries no pull number)\n`);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("names no commit this gate can read the subject from");
    expect(result.stderr).toContain("head <sha>, for: subject");
  });

  it("stops on a `for: subject` refusal naming a commit this checkout does not have", () => {
    // The state a refused head is in after a force-push, which is the ordinary way a subject gets
    // amended. `subjectAt` swallows the git error and returns an empty string, so a comparison reads
    // it as "not this message" and the refusal clears at exactly the moment it should still block.
    // The patch-id spelling of the same uncertainty already stops; this is the same branch.
    const { dir } = repo();
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` + "Refused-by: independent-reviewer, head 9f3c1a2b4d5e6f708192a3b4c5d6e7f8091a2b3c, for: subject (the subject carries no pull number)\n",
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("names no commit this gate can read the subject from");
    expect(result.stderr).toContain("which this checkout does not have");
  });

  it("stops on a `for: subject` refusal naming a tree, which has no message to compare", () => {
    // A tree has no message, so the block came from the tree arm while the message claimed a subject
    // match that was never computed - and it could never clear by the amend it asks for, because
    // amending a subject leaves the tree identical.
    const { dir } = repo();
    const tree = git(dir, ["rev-parse", "HEAD^{tree}"]);
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` + `Refused-by: independent-reviewer, tree ${tree}, for: subject (the subject carries no pull number)\n`,
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("names no commit this gate can read the subject from");
    expect(result.stderr).toContain("a tree carries no message");
    expect(result.stderr).not.toContain("carries the message it named");
  });

  it("still admits a plain verdict carrying a trailing parenthetical, which is not a condition", () => {
    // The refused-`for:` rule is new, not inherited: this gate has always read a parenthetical after
    // a signature as a note and signed anyway. The case is here so the sentence that claimed
    // otherwise cannot come back without reding.
    const { dir } = repo();
    const result = runGate(dir, `${rangeLine(dir)} (read the gate diff)\n`, ["--require-signatures", "1"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });

  // A `for:` this gate cannot read used to fail the pull outright, and that list is collected before
  // any supersession logic runs - which is how #3051 sat unlandable at 9c02d88b with three valid
  // signatures on it, over two refusals carrying a prose `for:` and naming patch-ids that cut does
  // not carry.
  //
  // What the value does is narrower, and it depends on the kind of line, which is the distinction the
  // cases below pin. A signature makes a coverage claim, so one whose `for:` says nothing this gate
  // reads is not counted. A refusal makes no coverage claim at all, so its `for:` value is irrelevant
  // and the line blocks exactly as it did - and is cleared by the same `Superseded:` line as any other
  // refusal about something that is not this cut.
  it("still blocks on a refusal carrying a prose `for:`, at the patch-id it names", () => {
    const { dir, patchId } = repo();
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` + `Refused-by: independent-reviewer, patch-id ${patchId}, for: the money path is not covered\n`,
      ["--require-signatures", "1"],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a reviewer refused this cut's patch-id");
    // Named as a refusal that stands, which is a different fact from a signature that did not count.
    expect(result.stderr).toContain("refusal recorded, and it still blocks until superseded");
    expect(result.stderr).toContain("for: the money path is not covered");
  });

  it("clears the same refusal by supersession when the patch-id it names is not this cut's", () => {
    // The whole point of the fix: the refusal keeps blocking, and the supersession logic it used to be
    // denied now runs and clears it.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` +
        `Refused-by: independent-reviewer, patch-id ${other}, for: the money path is not covered\n` +
        `Superseded: patch-id ${other}\n`,
      ["--require-signatures", "1"],
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
    expect(result.stderr).toContain("refusal recorded, and it still blocks until superseded");
  });

  it("does not count a signature whose `for:` is prose, and names it as a signature", () => {
    // The mistake this has to survive: a `Reviewed-by:` that carries a `for:` sentence. Counting it
    // would let a line assert coverage without saying what it covers - and the mutation that reads the
    // prose as an absent field makes this body pass, which is why the case is here.
    const { dir } = repo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    const base = git(dir, ["rev-parse", "HEAD~1"]);
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` +
        `Reviewed-by: second reviewer, head ${head}, range ${base}..${head}, for: see the note above\n`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
    expect(result.stderr).toContain("signature not counted: Reviewed-by: second reviewer");
    expect(result.stderr).toContain("for: see the note above");
  });

  it("refuses a verdict line that carries `for:`, which is a refusal's field", () => {
    const { dir } = repo();
    const result = runGate(dir, `${rangeLine(dir)}, for: diff\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a verdict line carries `for:`");
  });
});
