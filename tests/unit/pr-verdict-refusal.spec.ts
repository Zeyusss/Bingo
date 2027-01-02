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

  it("clears the same refusal from a comment, because the record has two homes", () => {
    // The twin of the case above, one line moved: the refusal is still in the body, the `Superseded:`
    // line is in a comment instead. The gate reads both places - `readReviewLines(body)` and
    // `readReviewLines(comment.body, ...)` - so a clearing line in a comment clears the refusal, and
    // that is what happened live on #3169 before any case asserted it.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const comments = path.join(dir, "comments.json");
    fs.writeFileSync(
      comments,
      JSON.stringify([
        {
          author: { login: "independent-reviewer" },
          authorAssociation: "MEMBER",
          body: `Superseded: patch-id ${other}\n`,
        },
      ]),
    );
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` + `Refused-by: independent-reviewer, patch-id ${other}, for: the money path is not covered\n`,
      ["--require-signatures", "1", "--comments-file", comments],
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });

  it("clears a refusal that was itself posted as a comment, which is the shape a lane produced", () => {
    // The live instance: on #3169 the refusal was a comment and the clearing was another comment, both
    // read through the same call. The case above moves the clearing only; this one moves the whole
    // document, so the shape that actually happened is the one that is pinned.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const comments = path.join(dir, "comments.json");
    fs.writeFileSync(
      comments,
      JSON.stringify([
        {
          author: { login: "independent-reviewer" },
          authorAssociation: "MEMBER",
          body: `Refused-by: independent-reviewer, patch-id ${other}, for: the money path is not covered\n`,
        },
        {
          author: { login: "landing hand" },
          authorAssociation: "MEMBER",
          body: `Superseded: patch-id ${other}\n`,
        },
      ]),
    );
    const result = runGate(dir, `${rangeLine(dir)}\n`, ["--require-signatures", "1", "--comments-file", comments]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
    // The refusal has to have been read for this case to mean anything: without this line the case
    // passes with comments ignored entirely, because a gate that reads no refusal has nothing to
    // clear and also exits 0. Measured - with the comment read disabled the other case redded and
    // this one stayed green until this assertion was added.
    expect(result.stderr).toContain("refusal recorded, and it still blocks until superseded");
  });

  it("tells a reader the clearing line can go in the body or in a comment, in that sentence", () => {
    // The sentence was the defect: it said the record "belongs in the body" while the gate had read
    // comments for two cuts, and a person worked the difference out by trying. Pinned by equality on
    // the whole sentence rather than by a word, because a message that mentions comments anywhere
    // would pass a looser test while still telling the reader to write in the wrong place.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runGate(
      dir,
      `${rangeLine(dir)}\n` + `Refused-by: independent-reviewer, patch-id ${other}, for: the money path is not covered\n`,
      ["--require-signatures", "1"],
    );

    expect(result.status).toBe(1);
    const said = `${result.stdout}${result.stderr}`;
    const sentence = said.split("\n").find((line) => line.includes("Superseded: patch-id <the id the refusal named>"));
    expect(sentence).toBe(
      "A refusal about a head or a diff this pull no longer carries belongs in the body or in a comment as the record, " +
        "and it has to say so: write `Superseded: patch-id <the id the refusal named>` - or `Superseded: head <sha>` - " +
        "under it, in the body or in a comment. Without that line the gate cannot tell a refusal that was answered " +
        "from one that was dropped, and a dropped refusal is how a refused cut gets re-cut and signed with the " +
        "objection still standing.",
    );
  });

  it("fails a pull that carries a stale patch-id line beside its matching signatures", () => {
    // The ordering, measured on #3177 at 2026-12-31: the same input minus the correct line failed,
    // the stale line alone failed, and the stale line beside enough matching signatures exited 0 -
    // because the count was met and the gate exited green before it reached this comparison. A pull
    // with its two lines and a stranded line from an earlier cut therefore passed, and the documents
    // say it must not.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const comments = path.join(dir, "comments.json");
    fs.writeFileSync(
      comments,
      JSON.stringify([
        {
          id: 8258948865,
          author: { login: "zeyusss" },
          authorAssociation: "OWNER",
          body: `Reviewed-by: reviewer-c, patch-id ${other}\n`,
        },
      ]),
    );
    const result = runGate(
      dir,
      `Reviewed-by: reviewer-a, patch-id ${patchId}\nReviewed-by: reviewer-b, patch-id ${patchId}\n`,
      ["--require-signatures", "2", "--comments-file", comments],
    );

    expect(result.status).toBe(1);
    const said = `${result.stdout}${result.stderr}`;
    expect(said).toContain("a verdict line names a patch-id that is not the diff being merged");
    expect(said).toContain(other);
    // The line a person has to delete, named by the comment that carries it, so the fix is a
    // deletion rather than an investigation.
    expect(said).toContain("comment 8258948865");
    expect(said).toContain("Withdraw it");
  });

  it("names the stale line when the pull carries no matching signature at all", () => {
    // The arm the old order already got right, kept so the move cannot take it away: with nothing
    // matching, the count check never fired (it requires `matching.length > 0`) and the run reached
    // the patch-id comparison. It is the same defect this cut reports first at every other count.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runGate(dir, `Reviewed-by: reviewer-c, patch-id ${other}\n`, [
      "--require-signatures",
      "2",
    ]);

    expect(result.status).toBe(1);
    const said = `${result.stdout}${result.stderr}`;
    expect(said).toContain("a verdict line names a patch-id that is not the diff being merged");
    expect(said).toContain(other);
  });

  it("names the stale line when the pull is one signature short of its count", () => {
    // The arm the old order hid, and the reason this cut exists: one matching line of the two a money
    // cut requires, beside a stranded line from an earlier cut. The count check used to fire first and
    // the stranded line was not mentioned until the next run - after the person had added the
    // signature, which is the one thing they could have worked out without being told. Measured on
    // #3188 at 2026-12-31: the first run said "fewer signatures", the second said "delete this line".
    //
    // Flip the order back and this case reds on "fewer signatures than this cut requires" while the
    // zero-signature case above still passes, which is what makes the pair evidence rather than one
    // assertion written twice.
    const { dir, patchId } = repo();
    const other = patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runGate(
      dir,
      `Reviewed-by: reviewer-a, patch-id ${patchId}\nReviewed-by: reviewer-c, patch-id ${other}\n`,
      ["--require-signatures", "2"],
    );

    expect(result.status).toBe(1);
    const said = `${result.stdout}${result.stderr}`;
    expect(said).toContain("a verdict line names a patch-id that is not the diff being merged");
    expect(said).toContain(other);
    expect(said).not.toContain("fewer signatures than this cut requires");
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

const reparented = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-reparent-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "gate@example.test"]);
  git(dir, ["config", "user.name", "gate"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  // The cut, signed where it was cut.
  git(dir, ["checkout", "-q", "-b", "cut"]);
  fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "the cut"]);
  const signedHead = git(dir, ["rev-parse", "HEAD"]);
  const signedTree = git(dir, ["rev-parse", "HEAD^{tree}"]);
  // Another landing moves the branch the cut is measured against, which is the whole of the row.
  git(dir, ["checkout", "-q", "-b", "moved", base]);
  fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "another landing"]);
  const landingBase = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-q", "cut"]);
  git(dir, ["rebase", "-q", landingBase]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  const headTree = git(dir, ["rev-parse", "HEAD^{tree}"]);
  const patchId = spawnSync("sh", ["-c", `git diff ${landingBase} ${head} | git patch-id --stable | cut -d" " -f1`], {
    cwd: dir,
    encoding: "utf8",
  }).stdout.trim();
  fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n`);
  return { dir, base, landingBase, signedHead, signedTree, head, headTree, patchId };
};

type RunAt = { dir: string; head: string; headTree: string; landingBase: string };

const runAt = (ctx: RunAt, body: string) => {
  fs.writeFileSync(path.join(ctx.dir, "body.txt"), body);
  return spawnSync(
    process.execPath,
    [
      GATE,
      "--body-file",
      path.join(ctx.dir, "body.txt"),
      "--head",
      ctx.head,
      "--head-tree",
      ctx.headTree,
      "--base",
      ctx.landingBase,
      "--commits-file",
      path.join(ctx.dir, "commits.txt"),
    ],
    { cwd: ctx.dir, encoding: "utf8" },
  );
};

describe("the verdict gate and a line a re-parent dropped", () => {
  it("names the line that fell for naming the old head, and says a re-sign is what it needs", () => {
    // Row 4336's second arm: a re-parent requires a re-sign, and the cost has to be a decision rather
    // than a surprise. "fewer signatures than this cut requires" is true of a line that fell for this
    // reason and of one that fell for any other, so the refusal names this one: which head it named,
    // which head is being merged, and that the fix is to sign at the new one.
    const ctx = reparented();
    const result = runAt(
      ctx,
      `Reviewed-by: lane-a, head ${ctx.signedHead}\n` +
        `Reviewed-by: lane-b, patch-id ${ctx.patchId}\n`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
    expect(result.stderr).toContain(`lane-a (head ${ctx.signedHead}, against head ${ctx.head})`);
    expect(result.stderr).toContain(`re-sign at ${ctx.head}`);
    // And the ways out that do survive a re-parent are named with it, so the lane has somewhere to go.
    // What each of them is, and that following any one is admitted, is the next case's question.
    expect(result.stderr).toContain(`patch-id ${ctx.patchId}`);
  });

  it("admits every way out the sentence names, so a lane that follows it is not refused again", () => {
    // v2 named `range <base>..<head>` as the shape that survives a re-parent, and the gate refuses a
    // line carrying only a range - "a review line names only a base or a range" - before anything is
    // replayed. A sentence that tells a lane to do something the gate refuses costs it another round
    // trip, which is worse than the silence the sentence replaced, because the lane trusts it. So the
    // ways the sentence names are driven here and each one has to be admitted: a name in the message
    // that no line can follow is what this case exists to red on.
    const ctx = reparented();
    const refused = runAt(ctx, `Reviewed-by: lane-a, head ${ctx.signedHead}\n`);
    expect(refused.status).toBe(1);
    const moved = "named a commit that is not the head being merged";
    expect(refused.stderr).toContain(moved);
    // The sentence itself, and only the sentence: the gate prints the accepted forms in its other
    // refusals too, so a check over the whole stderr passes on words this sentence does not say - which
    // is how the first version of this case went green over a sentence naming a shape the gate refuses.
    const sentence = refused.stderr.slice(refused.stderr.indexOf(moved));

    const ways: Array<{ where: string; named: string; line: (reviewer: string) => string }> = [
      {
        where: "the head being merged",
        named: `re-sign at ${ctx.head}`,
        line: (reviewer) => `Reviewed-by: ${reviewer}, head ${ctx.head}\n`,
      },
      {
        where: "the patch-id alone",
        named: `patch-id ${ctx.patchId}`,
        line: (reviewer) => `Reviewed-by: ${reviewer}, patch-id ${ctx.patchId}\n`,
      },
      {
        where: "the head with its base",
        named: "`head <sha>, base <sha>`",
        line: (reviewer) => `Reviewed-by: ${reviewer}, head ${ctx.head}, base ${ctx.landingBase}\n`,
      },
    ];

    for (const way of ways) {
      // The sentence names this way out...
      expect({ where: way.where, named: sentence.includes(way.named) }).toEqual({ where: way.where, named: true });
      // ...and two reviewers in that shape are what the gate requires by default, so following it lands.
      const followed = runAt(ctx, way.line("lane-a") + way.line("lane-b"));
      expect({ where: way.where, status: followed.status, refused: followed.stderr.includes("fewer signatures") }).toEqual({
        where: way.where,
        status: 0,
        refused: false,
      });
    }

    // And the shape the sentence must never offer again. A range on its own identifies a comparison
    // rather than the thing that was read, so it is refused by shape before anything is replayed -
    // v2's sentence named exactly that, which is the defect this case is for. Two lines, so the
    // refusal is the shape rule and not a short count.
    const rangeAlone = runAt(
      ctx,
      `Reviewed-by: lane-a, range ${ctx.landingBase}..${ctx.head}\n` +
        `Reviewed-by: lane-b, range ${ctx.landingBase}..${ctx.head}\n`,
    );
    expect(rangeAlone.status).toBe(1);
    expect(rangeAlone.stderr).toContain("a review line names only a base or a range");
    expect(sentence).not.toContain("range <base>..<head>");
  });

  it("leaves the message alone when the line fell for another reason", () => {
    // The control: two patch-id lines, one of them another change's id. It falls for naming a
    // different change and not for naming a head that moved, so the sentence above must not appear -
    // a refusal that tells every lane to re-sign is the noise this exists to avoid.
    const ctx = reparented();
    const other = ctx.patchId.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const result = runAt(
      ctx,
      `Reviewed-by: lane-a, patch-id ${ctx.patchId}\n` + `Reviewed-by: lane-b, patch-id ${other}\n`,
    );

    expect(result.status).toBe(1);
    // The line fell for naming another change, and since 2026-12-31 that is the reason reported first:
    // the patch-id comparison now runs before the count, so the answer names the line to delete instead
    // of the signature the pull is short of. What this case is for is unchanged - the sentence that
    // tells every lane to re-sign must not appear for a line that fell for a different reason.
    expect(result.stderr).toContain("a verdict line names a patch-id that is not the diff being merged");
    expect(result.stderr).not.toContain("named a commit that is not the head being merged");
  });
});

/** The spellings a message tells a lane to write, as the message writes them. */
const shapesNamed = (message: string): string[] =>
  [...message.matchAll(/`([^`]*<[a-z]+>[^`]*)`/g)].map((match) => match[1]);

/** The line a lane would write from one of those spellings, with the fixture's shas in place. */
const lineFromShape = (
  shape: string,
  ctx: { head: string; landingBase: string; patchId: string },
  reviewer: string,
): string => {
  const shas = [ctx.head, ctx.landingBase];
  let next = 0;
  const filled = shape.replace(/<(head|base|id|sha|name)>/g, (_whole, name: string) =>
    name === "head"
      ? ctx.head
      : name === "base"
        ? ctx.landingBase
        : name === "id"
          ? ctx.patchId
          : name === "name"
            ? reviewer
            : shas[Math.min(next++, shas.length - 1)],
  );
  return `${filled.startsWith("Reviewed-by:") ? filled : `Reviewed-by: ${reviewer}, ${filled}`}\n`;
};

describe("the verdict gate and the spellings its header offers", () => {
  it("admits every spelling the header tells a lane to write, so none is refused by shape", () => {
    // The header lists what to write, and a spelling on that list which the gate refuses by shape is
    // the same defect as a refusal naming one - worse, because a lane reaches the header before it
    // ever sees a refusal. `range <base>..<head>` sat on that list until row 4336, and a line
    // carrying only a range is refused before anything is replayed. The list is read from the file
    // rather than copied here, so a spelling added to it is driven on the day it is added.
    const source = fs.readFileSync(path.join(ROOT, "scripts/pr-verdict-gate.mjs"), "utf8");
    const start = source.indexOf("Which of the four to write");
    const end = source.indexOf("The id is always this gate's own arithmetic");
    expect({ found: start > -1, ordered: end > start }).toEqual({ found: true, ordered: true });

    const ctx = reparented();
    const spellings = shapesNamed(source.slice(start, end));
    // A list this case could not read would be a green over nothing.
    expect(spellings.length).toBeGreaterThan(0);
    for (const spelling of spellings) {
      const followed = runAt(ctx, lineFromShape(spelling, ctx, "lane-a") + lineFromShape(spelling, ctx, "lane-b"));
      expect({ spelling, status: followed.status, refused: followed.stderr.includes("names only a base or a range") }).toEqual({
        spelling,
        status: 0,
        refused: false,
      });
    }
  });
});

const twoCommitCut = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-stale-head-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "gate@example.test"]);
  git(dir, ["config", "user.name", "gate"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "the cut's first commit"]);
  const first = git(dir, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "the head"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  const headTree = git(dir, ["rev-parse", "HEAD^{tree}"]);
  const patchId = spawnSync("sh", ["-c", `git diff ${base} ${head} | git patch-id --stable | cut -d" " -f1`], {
    cwd: dir,
    encoding: "utf8",
  }).stdout.trim();
  fs.writeFileSync(path.join(dir, "commits.txt"), `${first}\n${head}\n`);
  return { dir, base, landingBase: base, first, head, headTree, patchId };
};

describe("the verdict gate and a head-only line it cannot reconstruct", () => {
  it("admits the re-sign it names, and refuses the range-only spelling it used to offer", () => {
    // The other refusal that offered the range spelling: a line naming a commit of this pull that is
    // not the head, with no base, stops the run because the gate cannot reconstruct the diff that
    // line signed. What it tells the lane to write has to be a line the gate then admits - v2 left
    // `range <base>..<head>` on that list, and the shape rule refuses a line carrying only a range.
    const ctx = twoCommitCut();
    const refused = runAt(ctx, `Reviewed-by: lane-a, head ${ctx.first}\n`);
    expect(refused.status).toBe(2);
    const marker = "names a head and no base";
    expect(refused.stderr).toContain(marker);
    // The message, and only the message: the gate prints accepted forms in its other refusals too.
    const message = refused.stderr.slice(refused.stderr.indexOf(marker));

    const spellings = shapesNamed(message);
    expect(spellings.length).toBeGreaterThan(0);
    for (const spelling of spellings) {
      const followed = runAt(ctx, lineFromShape(spelling, ctx, "lane-a") + lineFromShape(spelling, ctx, "lane-b"));
      expect({ spelling, status: followed.status }).toEqual({ spelling, status: 0 });
    }

    // And the spelling it must not offer again, driven rather than asserted: a range on its own is
    // refused by shape before anything is replayed.
    const rangeAlone = runAt(
      ctx,
      `Reviewed-by: lane-a, range ${ctx.base}..${ctx.head}\n` + `Reviewed-by: lane-b, range ${ctx.base}..${ctx.head}\n`,
    );
    expect(rangeAlone.status).toBe(1);
    expect(rangeAlone.stderr).toContain("a review line names only a base or a range");
  });
});

describe("the verdict gate and the separator a lane writes", () => {
  // Rows 4345 and 4358. 4338 closed one way a single lane could count itself; these are two more,
  // twelve lines away in the same parser. One spelling of a separator made a lane two reviewers, and
  // another made a reviewer no one: the label was everything before the first field with only
  // `[,\s]+` trimmed, so `lane-a;` was a different name from `lane-a`, and a separator between two
  // fields dropped the line where the refusal could not name it.
  it("still reads two lines from one lane as one reviewer", () => {
    // The dedupe that already worked, kept as the control: the fix must not make a lane's second line
    // count, and it must not stop the first one counting either.
    const r = repo();
    const result = runGate(r.dir, `Reviewed-by: lane-a, head ${r.head}\nReviewed-by: lane-a, head ${r.head}\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
    expect(result.stderr).toContain("1 distinct reviewer(s)");
  });

  it("reads a name followed by any separator as the same reviewer, so one lane cannot be two", () => {
    // Driven through every separator a lane might type between its name and the first field. Each of
    // these was a second signature before this cut: the label text differed by one character.
    for (const separator of [";", " -", ":", "|", "/", "+", "."]) {
      const r = repo();
      const result = runGate(
        r.dir,
        `Reviewed-by: lane-a, head ${r.head}\nReviewed-by: lane-a${separator} head ${r.head}\n`,
      );
      expect({ separator, status: result.status }).toEqual({ separator, status: 1 });
      expect({ separator, countedTwo: result.stderr.includes("2 distinct reviewer(s)") }).toEqual({
        separator,
        countedTwo: false,
      });
    }
  });

  it("passes on the second lane rather than on the separator", () => {
    // The other direction: a lane's two spellings must not carry the count, and a genuinely different
    // second lane must. The OK line names the two lanes, not three names.
    const r = repo();
    const result = runGate(
      r.dir,
      `Reviewed-by: lane-a, head ${r.head}\n` +
        `Reviewed-by: lane-a; head ${r.head}\n` +
        `Reviewed-by: lane-b, head ${r.head}\n`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("lane-a, lane-b reviewed");
    expect(result.stdout).toContain("2 distinct reviewer(s)");
  });

  it("names a line whose fields are separated by something it cannot read", () => {
    // Row 4358. The line is not a signature, and the count refusal used to say only that the count was
    // short: a lane reading that re-signs, or writes the same line again, instead of fixing one
    // character. The separator is named with the line.
    const r = repo();
    const result = runGate(
      r.dir,
      `Reviewed-by: lane-a, head ${r.head}; base ${r.base}\n` + `Reviewed-by: lane-b, head ${r.head}\n`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("did not parse");
    expect(result.stderr).toContain("did not become fields");
    expect(result.stderr).toContain('the fields are separated by ";"');
    expect(result.stderr).toContain("A review line separates its fields with a comma or a space.");
  });

  it("reads every spelling of one lane's name as that lane", () => {
    // The label text a lane types for itself, pair by pair: punctuation between words, the connector
    // word against its symbol, doubled and single spaces, casing, a comma inside a person's name. Each
    // pair is one lane, and each pair was two reviewers while the count compared the strings.
    const pairs: Array<[string, string]> = [
      ["independent reviewer, second line, non-money lane", "independent reviewer second line, non-money lane"],
      ["money and security reviewer 2", "money & security reviewer 2"],
      ["money and security reviewer 2", "money + security reviewer 2"],
      ["third independent reviewer", "third  independent reviewer"],
      ["non-money lane", "non money lane"],
      ["Doe, John", "Doe,John"],
      ["Lane-A", "lane-a"],
      ["lane-a", "lane-a;"],
      ["lane-a", "lane-a -"],
      ["lane-a", "lane-a &"],
      ["lane-a", "lane-a \u00b7"],
      ["lane-a", "lane-a ->"],
      ["lane-a (second line)", "lane-a"],
    ];
    for (const [one, two] of pairs) {
      const r = repo();
      const result = runGate(r.dir, `Reviewed-by: ${one}, head ${r.head}\nReviewed-by: ${two}, head ${r.head}\n`);
      expect({ pair: `${one} / ${two}`, status: result.status }).toEqual({ pair: `${one} / ${two}`, status: 1 });
      expect({ pair: `${one} / ${two}`, one: result.stderr.includes("1 distinct reviewer(s)") }).toEqual({
        pair: `${one} / ${two}`,
        one: true,
      });
    }
  });

  it("drops the connector word and only the connector word", () => {
    // `and` is dropped as a token, so `&` and `+` read the same as the word; a name that merely
    // contains those letters is one token and stays, which is the way this rule is easy to get wrong.
    const r = repo();
    const sand = runGate(r.dir, `Reviewed-by: Sand, head ${r.head}\nReviewed-by: S, head ${r.head}\n`);
    expect(sand.status).toBe(0);
    expect(sand.stdout).toContain("2 distinct reviewer(s)");

    // The connector is read as the word it stands for, with and without the spaces around it: the
    // glued spelling is the one that needs the mapping, because without it `money&security` is one
    // token and no token-drop can reach it.
    for (const connected of ["money + security reviewer 2", "money & security reviewer 2", "money&security reviewer 2", "money+security reviewer 2"]) {
      const r = repo();
      const result = runGate(
        r.dir,
        `Reviewed-by: ${connected}, head ${r.head}\n` +
          `Reviewed-by: money and security reviewer 2, head ${r.head}\n`,
      );
      expect({ connected, status: result.status }).toEqual({ connected, status: 1 });
      expect({ connected, one: result.stderr.includes("1 distinct reviewer(s)") }).toEqual({ connected, one: true });
    }
  });

  it("refuses the author's own name whatever separator follows it", () => {
    // Row 4338's rule held for the comma and for nothing else: the label was everything before the
    // first field, so `gate;`, `gate -`, `gate |` and `gate (second)` were all names the identity rule
    // had never seen, and each one signed as an independent reviewer beside a genuine lane. The name
    // is now compared as its words, so every spelling is the author and none of them is a signature.
    const separators = [
      ",",
      ";",
      " -",
      " \u2013",
      " \u2014",
      ":",
      "|",
      "/",
      "+",
      ".",
      " &",
      " \u00b7",
      " ->",
      " ;",
      "  ",
      "\t",
      " (second)",
      ",,",
      " ::",
      " | ",
      " +",
    ];
    for (const separator of separators) {
      const r = repo();
      const result = runGate(
        r.dir,
        `Reviewed-by: gate${separator} head ${r.head}\nReviewed-by: lane-b, head ${r.head}\n`,
      );
      expect({ separator, status: result.status }).toEqual({ separator, status: 1 });
      expect({ separator, named: result.stdout.includes("name an author or committer of this pull") }).toEqual({
        separator,
        named: true,
      });
    }
  });

  it("trims a hyphen off the end of a name, and keeps a digit that is part of it", () => {
    // The class the trim is written with is easy to get wrong in a way no reading shows, so this case
    // reads the name back out of the OK line rather than counting reviewers - the dedupe key normalises
    // punctuation on its own, and a count cannot see the difference. Two assertions, each for a
    // different way to get the class wrong: with the dash dropped from it a name ending in a hyphen
    // keeps the hyphen and the line is reported under a name the lane did not write, and with the dash
    // written as a range the range swallows letters and digits and `reviewer 2` loses its `2`.
    const hyphen = repo();
    const trimmed = runGate(hyphen.dir, `Reviewed-by: lane-a-, head ${hyphen.head}\n`, ["--require-signatures", "1"]);
    expect(trimmed.status).toBe(0);
    expect(trimmed.stdout).toContain("pr verdict: OK - lane-a reviewed");
    expect(trimmed.stdout).not.toContain("lane-a- reviewed");

    const digits = repo();
    const kept = runGate(digits.dir, `Reviewed-by: reviewer 2, head ${digits.head}\n`, ["--require-signatures", "1"]);
    expect(kept.status).toBe(0);
    expect(kept.stdout).toContain("pr verdict: OK - reviewer 2 reviewed");
  });
});

// Row 4359, the script half. `laneKey` split on `[^a-z0-9]+`, which is ASCII: an Arabic, Greek or
// accented name split into no tokens at all, so every such name shared the empty key - two lanes read
// as one, and a name read as no name. That fails closed rather than forging anything, but it refuses a
// landing signed by a lane whose name is not ASCII, and the separator hole the same key closed is
// #3113's half, not this one.
describe("the verdict gate and a name outside ASCII", () => {
  /** A repository whose commits carry `name` as both author and committer. */
  const repoAuthoredBy = (name: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-unicode-"));
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "gate@example.test"]);
    git(dir, ["config", "user.name", name]);
    fs.writeFileSync(path.join(dir, "f.txt"), "one\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "base"]);
    fs.appendFileSync(path.join(dir, "f.txt"), "two\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "head"]);
    const head = git(dir, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n`);
    return { dir, head };
  };

  it("counts two lanes whose names are in a non-Latin script as two reviewers", () => {
    // Under an ASCII key both names are the empty string, so the second line deduped against the first
    // and one lane disappeared. Two people, two signatures.
    const { dir, head } = repoAuthoredBy("gate");
    const result = runGate(dir, `Reviewed-by: سند, head ${head}\nReviewed-by: ليلى, head ${head}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 distinct reviewer(s) signed");
  });

  it("counts a name in Arabic beside a name in Latin as two reviewers", () => {
    // The mixed case, which is the one a repository with two alphabets actually has: the empty key
    // collided with nothing here, but a rule that keeps one script and drops the other is the same
    // defect waiting for the second lane.
    const { dir, head } = repoAuthoredBy("gate");
    const result = runGate(dir, `Reviewed-by: سند, head ${head}\nReviewed-by: Sanad, head ${head}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 distinct reviewer(s) signed");
  });

  it("still refuses the author's own Arabic name, with a separator after it", () => {
    // The identity rule has to work in the same alphabet: a pull whose author is سند cannot be signed
    // by سند, and the separator must not buy a second identity here either.
    const { dir, head } = repoAuthoredBy("سند");
    const result = runGate(dir, `Reviewed-by: سند; head ${head}\nReviewed-by: second reviewer, head ${head}\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
  });
});

// Row 4366, the mark fold. Making the keys exact turned the base's over-broad refusal into an
// admission: on the old ASCII key every non-Latin name shared the empty key, so the identity rule
// refused all of them by accident, and at the exact key an author could sign their own pull by typing
// their own name with a diacritic added or dropped. The cells below are the ones that fail without the
// fold; the two controls are the ones it must not eat.
describe("the verdict gate and a mark in the signer's name", () => {
  /** A repository whose commits carry `name` as both author and committer. */
  const repoAuthoredBy = (name: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-mark-"));
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "gate@example.test"]);
    git(dir, ["config", "user.name", name]);
    fs.writeFileSync(path.join(dir, "f.txt"), "one\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "base"]);
    fs.appendFileSync(path.join(dir, "f.txt"), "two\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "head"]);
    const head = git(dir, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n`);
    return { dir, head };
  };

  const MARKS: [string, string][] = [
    ["محمد", "مُحَمَّد"],
    ["مُحَمَّد", "محمد"],
    ["أحمد", "احمد"],
    ["احمد", "أحمد"],
    ["José", "Jose"],
    ["Jose", "José"],
    ["Zoë", "Zoe"],
    ["שלום", "שָׁלוֹם"],
    ["αλφα", "άλφα"],
  ];

  it.each(MARKS)("refuses an author named %s signing as %s", (author, signed) => {
    // The author's own name with a mark added or dropped is still the author. Before the fold these
    // were two keys, so the line counted as an independent reviewer and the pull signed itself.
    const { dir, head } = repoAuthoredBy(author);
    const result = runGate(dir, `Reviewed-by: ${signed}, head ${head}\nReviewed-by: second reviewer, head ${head}\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
  });

  it.each([
    ["\ufb01", "fi"], // the ligature ﬁ, which is one character and two letters
    ["Ｚ", "Z"], // full width, which is a compatibility form of the same letter
  ])("folds %j and %j to one reviewer, so the compatibility forms cannot forge a second", (form, plain) => {
    // The other direction of the fold, and the one the reviewer named: a compatibility form of a name is
    // that name. Two lines that are one reviewer leave the cut one signature short, which is the safe
    // direction - a dedupe key may under-count and must never over-count.
    const { dir, head } = repoAuthoredBy("gate");
    const result = runGate(dir, `Reviewed-by: lane-${form}, head ${head}\nReviewed-by: lane-${plain}, head ${head}\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
  });

  it("keeps two names that differ by a letter apart, so the fold is marks and not letters", () => {
    // The control the reviewer named: `张伟` and `张伟娜` are two people. A fold that reached letters
    // would merge them, and a rule that merges reviewers is worse than the hole it closes.
    const { dir, head } = repoAuthoredBy("张伟");
    const result = runGate(dir, `Reviewed-by: 张伟娜, head ${head}\nReviewed-by: second reviewer, head ${head}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 distinct reviewer(s) signed");
  });

  it.each([
    ["soft hyphen U+00AD", "Jo\u00ADsé"],
    ["zero-width space U+200B", "Jo\u200Bsé"],
  ])("refuses an author named José signing with a %s inside it", (_label, signed) => {
    // Row 4366, v4. The fold dropped combining marks and then split on everything that is not a
    // letter or a digit - so a `Cf` character did not come out, it became a token boundary, and the
    // author's own name with one invisible character in it keyed as a second reviewer. Two invisible
    // characters, because a fold that handles one class of them is not a fold.
    const { dir, head } = repoAuthoredBy("José");
    const result = runGate(dir, `Reviewed-by: ${signed}, head ${head}\nReviewed-by: second reviewer, head ${head}\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
  });

  it.each([
    ["HANGUL FILLER U+3164", "Jo\u3164sé"],
    ["HANGUL CHOSEONG FILLER U+115F", "Jo\u115Fsé"],
    ["BRAILLE PATTERN BLANK U+2800", "Jo\u2800sé"],
  ])("refuses an author named José signing with a %s inside it", (_label, signed) => {
    // Row 4366, the next shape after the marks and the invisible characters: three code points that are
    // not marks and not `Cf`, each of which renders as nothing and each of which the split turned into a
    // token boundary instead of removing. Listed by code point because each is the only member of its
    // category that draws nothing.
    const { dir, head } = repoAuthoredBy("José");
    const result = runGate(dir, `Reviewed-by: ${signed}, head ${head}\nReviewed-by: second reviewer, head ${head}\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
  });

  it("keeps the Devanagari merge we decided to keep, so a mark-only difference is one lane", () => {
    // The control on the other side of the fold, and the one we chose deliberately: the `i` vowel sign
    // in किरण is a mark, so the fold reads it and करण as one key. That is the merge the reviewer and I
    // agreed to keep - a fold that dropped marks everywhere cannot make an exception for one script
    // without a table of exceptions, and the safe direction for a dedupe key is to under-count.
    const { dir, head } = repoAuthoredBy("किरण");
    const result = runGate(dir, `Reviewed-by: करण, head ${head}\nReviewed-by: second reviewer, head ${head}\n`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
  });

  it("keeps a Cyrillic homoglyph apart from its Latin twin", () => {
    // `І` (Cyrillic) against `I` (Latin) look alike and are different characters: a fold that reached
    // them would be reading shapes rather than letters, which no normalisation can do honestly.
    const { dir, head } = repoAuthoredBy("І");
    const result = runGate(dir, `Reviewed-by: I, head ${head}\nReviewed-by: second reviewer, head ${head}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 distinct reviewer(s) signed");
  });
});

// Row 4363. The normalised key that ships with #3113 has one edge that fails closed and one that is a
// HOLE. The closed-failing one is a real assertion and it lives here: two lanes that meant to be two are
// refused as one, which costs a round trip and never a false admission.
describe("the verdict gate and the dedupe key's closed-failing edge", () => {
  it("reads a parenthetical as a note, so a lane written with one is the same lane", () => {
    // The safe direction: one key, so two lines are one signature and the cut is refused rather than
    // forged. A parenthetical is a note about the line, not part of the name. Asserted by the count the
    // gate prints, not by "the keys differ" - a comparison alone would stay green if the fold inverted.
    const { dir } = repo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    const result = runGate(
      dir,
      `Reviewed-by: money lane (second), head ${head}\n` + `Reviewed-by: money lane, head ${head}\n`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("fewer signatures than this cut requires");
  });
});

// Row 4363, and this one is a HOLE rather than an accepted edge. `reviewer 2` and `reviewer2` are one
// person written two ways, and the key reads them as two - so two spellings of one person satisfy a cut
// that requires two signatures.
//
// This case pins the hole as it is today, and it says so: the admission is asserted, not the fix. It was
// first written the other way round - as the behaviour we want, marked so it self-closes when the fold
// lands - and that instrument was wrong, measurably: with the assertion broken to expect a status of 99
// it stayed green, and with the gate pointed at a directory that does not exist it stayed green too. Any
// failure at all read as "the hole is still open", so it could not tell the hole from a broken case.
//
// So: flip this case when the fold lands. The day `reviewer 2` and `reviewer2` are one key, the count
// below drops to one signature and this reds - which is the signal, and a broken fixture reds it too.
it("row 4363 hole: `reviewer 2` and `reviewer2` are admitted as two signatures, and must not be", () => {
  const { dir } = repo();
  const head = git(dir, ["rev-parse", "HEAD"]);
  const result = runGate(
    dir,
    `Reviewed-by: reviewer 2, head ${head}\n` + `Reviewed-by: reviewer2, head ${head}\n`,
  );

  // Today's admission, pinned. When the fold lands this becomes status 1 and "fewer signatures than
  // this cut requires", and the comment above comes out with it.
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("2 distinct reviewer(s) signed");
});

// A commits file the gate cannot read is not a pass. The landing hand hit this at 23:05 on 31 Dec: a
// JSON array where the flag wants one sha per line became one "commit" that matched nothing, the
// identity rule found nothing to check, and the run answered OK with no label checked.
describe("a commits file the gate cannot read", () => {
  it("is a refusal naming what it found, not a green run", () => {
    const { dir, head } = repo();
    fs.writeFileSync(path.join(dir, "commits.txt"), JSON.stringify([{ sha: head }]) + "\n");

    const result = runGate(dir, `Reviewed-by: a lane, head ${head}\n`, ["--require-signatures", "1"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("named no commit this gate could read");
    expect(result.stderr).toContain("one full sha per line");
  });

  it("refuses a file with one readable sha and one it cannot read", () => {
    // The shape a person produces: a full sha and `git log --oneline` pasted beside it, or a short sha
    // typed by hand. The short line used to be dropped in silence, so the run answered OK about a
    // subset of the file and nothing said which subset. One bad line is enough now.
    const { dir, head } = repo();
    fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n${head.slice(0, 7)}\n`);

    const result = runGate(dir, `Reviewed-by: a lane, head ${head}\n`, ["--require-signatures", "1"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a line this gate cannot read");
    expect(result.stderr).toContain("Line 2 of 2");
    expect(result.stderr).toContain("could not be read");
  });

  it("still passes when the file is one sha per line", () => {
    const { dir, head } = repo();

    const result = runGate(dir, `Reviewed-by: a lane, head ${head}\n`, ["--require-signatures", "1"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });
});

// And when the file is right but the checkout does not have the commits, the OK line itself has to say
// the rule did not run: the warning is on stderr and a green run is quoted by its OK line.
describe("a commit the checkout does not have", () => {
  it("says in the OK line that the identity rule did not run", () => {
    const { dir, head } = repo();
    const missing = "0".repeat(40);
    fs.writeFileSync(path.join(dir, "commits.txt"), `${head}\n${missing}\n`);

    const result = runGate(dir, `Reviewed-by: a lane, head ${head}\n`, ["--require-signatures", "1"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("The identity rule did not run");
    expect(result.stdout).toContain("1 of this pull's commit(s)");
  });
});

// A verdict line written with CRLF endings never parsed, and the failure it produced named a short
// count rather than the line. That is the mechanism behind three lost cycles on 1 January: the edit box
// writes carriage returns and the comment tool does not, so editing a comment in place to fix a stale
// sha destroyed the signature it was fixing, and the gate reported it as a missing signature.
describe("a verdict line that arrives with carriage returns", () => {
  it("reads the line rather than counting nothing", () => {
    const { dir, head } = repo();
    const body = `Reviewed-by: independent-reviewer, head ${head}\n`.replace(/\n/g, "\r\n");
    const result = runGate(dir, body, ["--require-signatures", "1"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("independent-reviewer reviewed");
  });

  it("accepts a comment whose every line ends CRLF, which is what a browser edit box writes", () => {
    // The end-to-end shape: the comment has to be accepted before the gate can read it, and the
    // selection that accepts it uses the same one definition of a review line. A CRLF comment was
    // dropped there, so its signature was not counted, not compared and not refused - it was absent.
    const { dir, patchId } = repo();
    const comments = path.join(dir, "comments.json");
    const body =
      [`Reviewed-by: first lane, patch-id ${patchId}`, `Reviewed-by: second lane, patch-id ${patchId}`].join("\r\n") + "\r\n";
    fs.writeFileSync(
      comments,
      JSON.stringify([{ author: { login: "independent-reviewer" }, authorAssociation: "MEMBER", body }]),
    );
    const result = runGate(dir, "nothing in the body\n", ["--require-signatures", "2", "--comments-file", comments]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 distinct reviewer(s) signed");
  });

  it("counts two lanes in a comment whose every line ends CRLF", () => {
    const { dir, patchId } = repo();
    // The two lines a real comment carries: one per lane, both with a CR at the end.
    const body = [`Reviewed-by: first lane, patch-id ${patchId}`, `Reviewed-by: second lane, patch-id ${patchId}`]
      .join("\r\n")
      .concat("\r\n");
    const result = runGate(dir, body, ["--require-signatures", "2"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 distinct reviewer(s) signed");
  });
});

// The gate printed "fewer signatures than this cut requires" over a body whose second line was there
// and unreadable, and the lane went looking for a reviewer that had already signed. A gate that knows
// enough to name the real fault must not name a neighbouring one.
describe("a signature line that did not parse", () => {
  it("names the line rather than a short count", () => {
    const { dir, head } = repo();
    const body = `Reviewed-by: first lane, head ${head}\nReviewed-by: second lane, head\n`;
    const result = runGate(dir, body, ["--require-signatures", "2"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("did not parse");
    expect(result.stderr).toContain("second lane");
    expect(result.stderr).not.toContain("fewer signatures than this cut requires");
  });
});

// 1 January 2027. The gate refused an unreadable line only when another line had parsed, so a body
// carrying one line that parsed and named nothing of this pull and one line that did not parse at all
// answered only about the first: the lane fixed it and met the second on the next run. The refusal
// that speaks now carries the parse sentence too, whichever refusal it is.
describe("a body with a line that did not parse and no line that matched", () => {
  it("names the line that did not parse, not only the one that named nothing", () => {
    const { dir } = repo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    const result = runGate(
      dir,
      `Reviewed-by: first lane, head ${"0".repeat(40)}\n` + `Reviewed-by: second lane, head\n`,
      ["--require-signatures", "1"],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the verdict names neither the head nor its tree");
    // The refusal is about a line that named something outside this pull, so it prints the head it
    // compared against - the sha the unused binding above was meant to carry, asserted rather than
    // declared.
    expect(result.stderr).toContain(head);
    expect(result.stderr).toContain("did not become fields");
    expect(result.stderr).toContain("second lane");
  });

  it("does not claim a separator the line did not use", () => {
    // The sentence about the separator is the one that made the carriage-return case findable, and it
    // is only true when the line wrote one. A message that names a separator on a line that wrote no
    // separator is the same confidently-wrong answer the row about it is about.
    const { dir } = repo();
    const result = runGate(dir, `Reviewed-by: a lane, head\n`, ["--require-signatures", "1"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("carries nothing this gate can read");
    expect(result.stderr).not.toContain("the fields are separated by");
    expect(result.stderr).not.toContain("The separator is named above");
  });
});

// The gate's own sentences are claims, and a claim nobody asserts can say anything. Two of them were
// describing something other than what the code does: one overclaimed that a head+base line survives
// any move of master, and the manifest did not say at all that a line naming another diff is refused
// by name rather than dropped.
describe("what the gate says about itself", () => {
  it("says what a re-parent must leave alone, in all three parts the comparison reads", () => {
    // The comparison reads the file set, the changed lines with the code they sit beside, and the
    // blobs when both sides share a base. A sentence that names only the changed lines is the
    // overclaim a lane then measures: a move that shifts the code beside the lines voids the line
    // with the hunks unchanged, and twice in one night a lane read that as the gate misbehaving.
    const { dir } = repo();
    const elsewhere = "1".repeat(40);

    const result = runGate(dir, `Reviewed-by: a lane, head ${elsewhere}\n`, ["--require-signatures", "1"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("with the same code beside them");
    expect(result.stderr).toContain("the same file blobs when both sides were cut from the same base");
    expect(result.stderr).toContain("A move that changes what the changed lines sit beside, or that changes a file's blob, voids it");
    expect(result.stderr).not.toContain("leaves the change itself alone");
  });

  it("says the same three parts in the doc paragraph the lane reads first", () => {
    const doc = fs.readFileSync(path.join(__dirname, "../../docs/WORKFLOW.md"), "utf8");
    const start = doc.indexOf("**Name the head and the base together");
    const paragraph = doc.slice(start, doc.indexOf("**The pair has a limit", start)).replace(/\s+/g, " ");

    expect(paragraph).toContain("the changed lines of each file in order with the code they sit beside");
    expect(paragraph).toContain("the file blobs when both sides were cut from the same base");
    expect(paragraph).toContain("What it does not survive is a move that changes the code those lines sit beside");
  });

  it("records in the manifest that a line naming another diff is refused by name", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../scripts/guard-manifest.json"), "utf8"));

    expect(manifest.scripts["pr-verdict-gate.mjs"].covers).toContain("A line naming another diff is refused by name");
  });
});

// Row 01MB3G9NNTZ: the id is compared whenever the line carries one.
//
// The patch-id was compared only on a line that named nothing else, so a line naming a correct head
// and a wrong id was admitted on the head alone - a signature pointing at a number nobody checked.
// Both directions are driven here, because with only the refusal a lane that posts the right id in
// the fuller form would be refused for being thorough.
describe("a verdict line carrying a head and a patch-id", () => {
  it("is refused when the id is not the diff being merged, however right the head is", () => {
    const { dir, head } = repo();

    const result = runGate(dir, `Reviewed-by: a lane, head ${head}, patch-id ${"b".repeat(40)}\n`, [
      "--require-signatures",
      "1",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a verdict line names a patch-id that is not the diff being merged");
    // The head is right, and the refusal says the head does not stand in for the id.
    expect(result.stderr).toContain("A head beside the id does not stand in for it");
  });

  it("still passes when the id is the diff being merged, so being thorough is not punished", () => {
    const { dir, head, patchId } = repo();

    const result = runGate(dir, `Reviewed-by: a lane, head ${head}, patch-id ${patchId}\n`, [
      "--require-signatures",
      "1",
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pr verdict: OK");
  });
});

// The pid half of the same rule, and the half that actually blocked three pulls on 2 January: #3300
// by a line at a superseded pid, #3298 by a line at a dead head, and #3297 by comment 8299025719 at
// pid 374ed668 while both its current lines sit at 867c223d - three written deletion requests in one
// night for one defect. A superseded line now loses the pid comparison as well as the head
// resolution; the newest line per reviewer still fails on either.
describe("a superseded verdict line and the patch-id", () => {
  const stalePid = "1".repeat(40);

  const comments = (built: { patchId: string }, first: { id: number; pid: string }, second: { id: number; pid: string }) =>
    JSON.stringify([
      { id: first.id, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${first.pid}\n` },
      { id: second.id, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${second.pid}\n` },
    ]);

  it("reads the newest line's patch-id, so a superseded pid does not refuse a corrected signature", () => {
    const built = repo();
    const file = path.join(built.dir, "comments.json");
    fs.writeFileSync(file, comments(built, { id: 8299025719, pid: stalePid }, { id: 8299100001, pid: built.patchId }));

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("a verdict line names a patch-id that is not the diff being merged");
  });

  it("takes the newest by id when the array lists it first, so arrival order cannot decide the pid either", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-newest-first.json");
    fs.writeFileSync(file, comments(built, { id: 8299100001, pid: built.patchId }, { id: 8299025719, pid: stalePid }));

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(0);
  });

  it("still refuses a stale patch-id on the newest line", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-newest-stale.json");
    fs.writeFileSync(file, comments(built, { id: 8299025719, pid: built.patchId }, { id: 8299100001, pid: stalePid }));

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a verdict line names a patch-id that is not the diff being merged");
    expect(result.stderr).toContain(stalePid);
  });
});

// #3298 was blocked by a line at a head the force-push had removed, while the reviewer's current line
// sat on the live head. The head stop is `unresolvedHeads`, but a line carrying head and base also
// reaches `compared`, which answers "one of the two diffs could not be read" - a finding about
// content for a range it never read. Both have to leave a superseded line alone.
describe("a superseded verdict line and a dead head", () => {
  const deadHead = "2".repeat(40);

  it("does not refuse a range whose head this checkout does not have when a newer line names the live head", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-dead-head.json");
    fs.writeFileSync(
      file,
      JSON.stringify([
        {
          id: 8299025719,
          author: { login: "the lane" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: the lane, head ${deadHead}, base ${built.base}\n`,
        },
        {
          id: 8299100001,
          author: { login: "the lane" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: the lane, head ${built.head}, base ${built.base}\n`,
        },
      ])
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("a head this checkout does not have");
    expect(result.stderr).not.toContain("could not be read");
  });

  // The stop is only reached on a run that is already failing, because a line that matches the merged
  // diff exits the gate OK before it. So the property that can be pinned here is the one that cost the
  // lane: a superseded line's unreadable head must not be what the run reports, when the reviewer has
  // already replaced that line. Without the supersession rule the run says "a head this checkout does
  // not have" and sends the lane to fetch a commit it does not need.
  it("does not report a superseded line's missing head as the reason a run failed", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-dead-head-unmatched.json");
    fs.writeFileSync(
      file,
      JSON.stringify([
        {
          id: 8299025719,
          author: { login: "the lane" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: the lane, head ${deadHead}, base ${built.base}\n`,
        },
        {
          id: 8299100001,
          author: { login: "the lane" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: the lane, tree ${"3".repeat(40)}\n`,
        },
      ])
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("names neither the head nor its tree");
    expect(result.stderr).not.toContain("a head this checkout does not have");
  });
});

// The arm nothing pinned: the content comparison. The pid arm skips a line with no patch-id and the
// head stop only asks whether the head exists, so a line that names a range and nothing else is
// answered by exactly one rule - "is this range the diff being merged". Measured by the non-money
// lane: disabling that comparison for every line, superseded or not, left 129 of 129 green.
describe("a verdict line naming a different change", () => {
  it("refuses a range whose content is not the diff being merged", () => {
    const built = repo();
    // A second change in the same clone: one commit on another branch, so the line's range is
    // readable - a different change, not an unreadable one.
    git(built.dir, ["checkout", "-q", "-b", "another-change"]);
    fs.writeFileSync(path.join(built.dir, "g.txt"), "another\n");
    // `g.txt` alone: `git add .` would carry commits.txt into that commit and the checkout back
    // would delete it, which is a fixture that fails for a reason unrelated to the rule.
    git(built.dir, ["add", "g.txt"]);
    git(built.dir, ["commit", "-qm", "another change"]);
    const otherHead = git(built.dir, ["rev-parse", "HEAD"]);
    git(built.dir, ["checkout", "-q", "-"]);

    const file = path.join(built.dir, "comments-other-change.json");
    fs.writeFileSync(
      file,
      JSON.stringify([
        {
          id: 8299100001,
          author: { login: "the lane" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: the lane, head ${otherHead}, base ${built.base}\n`,
        },
      ])
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the diff being merged is not the diff this verdict names");
    expect(result.stderr).toContain(otherHead);
  });
});

// The shape the gate is actually fed. The workflow read comments with
// `gh pr view --json comments --jq '[.comments[] | {author, authorAssociation, body}]'`, which carries
// no id, and the newest-per-reviewer rule ordered by id - so under the real payload every line stayed
// current and the gate kept the first line it met. #3304's re-signed pull was refused on the
// reviewer's superseded pid because of it. Every case above feeds the REST shape, which carries ids;
// that is what let this through.
describe("a payload with no comment ids", () => {
  const stalePid = "1".repeat(40);
  const projection = (first: string, second: string) =>
    JSON.stringify([
      { author: { login: "the lane" }, authorAssociation: "MEMBER", body: first },
      { author: { login: "the lane" }, authorAssociation: "MEMBER", body: second },
    ]);

  it("takes the last line in the array as the newest, so a superseded pid does not refuse the re-signed pull", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-projection.json");
    fs.writeFileSync(
      file,
      projection(`Reviewed-by: the lane, patch-id ${stalePid}\n`, `Reviewed-by: the lane, patch-id ${built.patchId}\n`),
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("a verdict line names a patch-id that is not the diff being merged");
  });

  it("still refuses a stale pid on the last line, so the fallback is an order and not an exemption", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-projection-stale.json");
    fs.writeFileSync(
      file,
      projection(`Reviewed-by: the lane, patch-id ${built.patchId}\n`, `Reviewed-by: the lane, patch-id ${stalePid}\n`),
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a verdict line names a patch-id that is not the diff being merged");
  });
});

// The shape gh actually produces: `id` is a node id string, not a number. #3309 ordered by max id
// when every comment had one, `Number("IC_kwDO...")` is NaN, and a max over NaN keeps the first
// element - so the gate kept the OLDEST line of the three on #3304 and refused a pull whose newest
// line was right. The fixtures passed because they used numbers. The order is now the arrival time.
describe("a gh-shaped payload, whose ids are node id strings", () => {
  const stalePid = "1".repeat(40);
  const gh = (first: { id: string; at: string; pid: string }, second: { id: string; at: string; pid: string }) =>
    JSON.stringify([
      { id: first.id, createdAt: first.at, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${first.pid}\n` },
      { id: second.id, createdAt: second.at, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${second.pid}\n` },
    ]);

  it("orders by the time the comment arrived, not by a node id string and not by position", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-gh.json");
    fs.writeFileSync(
      file,
      gh(
        { id: "IC_kwDOPGWCHM8AAAAB7s6lEg", at: "2027-01-02T07:10:08Z", pid: stalePid },
        { id: "IC_kwDOPGWCHM8AAAAB7tGUVw", at: "2027-01-02T07:22:07Z", pid: built.patchId },
      ),
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("a verdict line names a patch-id that is not the diff being merged");
  });

  it("still takes the newer time when the array lists the newer comment first", () => {
    // The property that separates a time order from a position order: gh does not promise which end
    // of the array the newest comment is at, and a rule that reads position would pick the stale line.
    const built = repo();
    const file = path.join(built.dir, "comments-gh-reversed.json");
    fs.writeFileSync(
      file,
      gh(
        { id: "IC_kwDOPGWCHM8AAAAB7tGUVw", at: "2027-01-02T07:22:07Z", pid: built.patchId },
        { id: "IC_kwDOPGWCHM8AAAAB7s6lEg", at: "2027-01-02T07:10:08Z", pid: stalePid },
      ),
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(0);
  });

  it("still refuses a stale pid on the newest line by time", () => {
    const built = repo();
    const file = path.join(built.dir, "comments-gh-newest-stale.json");
    fs.writeFileSync(
      file,
      gh(
        { id: "IC_kwDOPGWCHM8AAAAB7s6lEg", at: "2027-01-02T07:10:08Z", pid: built.patchId },
        { id: "IC_kwDOPGWCHM8AAAAB7tGUVw", at: "2027-01-02T07:22:07Z", pid: stalePid },
      ),
    );

    const result = runGate(built.dir, "nothing in the body\n", ["--require-signatures", "1", "--comments-file", file]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a verdict line names a patch-id that is not the diff being merged");
  });
});
