// The sha checker's rules, driven without a token, a network or a clone.
//
// It exists because two stale shas reached a body on 25 Dec: `git diff --name-status
// 2e4ce511..610b38c` in the file-list header and `Provenance: head 610b38c0..., patch-id
// 3df2fac3...` in the provenance line. Both came from edits applied to a copy of the body older
// than the last PATCH, both passed every gate, and both sent a reader to a head that no longer
// existed. A checker that cannot fail on those two is the defect it is meant to catch, so each
// case below is a fixture that must red and a fixture that must pass.
//
// The first version could not fail on two shapes of them. It exempted everything after the
// `### Signed` heading, and that heading sits near the end of a body, so the exemption covered
// the tail - where an appended edit lands. And it read only the first file-list line, so a stale
// header below a correct one was invisible. Those two shapes are the last two cases here.
//
// The third version narrows `Superseded:` to its own line. It had the block rule too, and a block is
// the right shape for a signature and the wrong one for a note: the note's whole use is to name a value
// that is stale by definition, so a note with a block is a place to park a stale sha with prose around
// it. The case below holds both arms - the same paragraph reds under the note and passes under a
// signature - and counts the problems so that excusing the note's own line and excusing the paragraph
// are both pinned rather than one standing in for the other.
const { checkBodyShas, shaTokens, fileListRanges, quotedFences } = require("../../scripts/lib/body-shas.js");
const { acceptedComments, reviewComments } = require("../../scripts/lib/review-comments.js");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const HEAD = "1125a21475928d977ea11d6f0bf95ff686f1db98";
const BASE = "ab0b2a49cabc2fa46c86d70f150623da52c3a82e";
const TREE = "6556ca77d46bd8d9a20dfc36aa67e4e1bf4a7b03";
const PATCH = "b116a76ade5ec9eb0b7300fd7ff626d405b6514f";
const known = { head: HEAD, base: BASE, tree: TREE, patchId: PATCH };

// The two lines that reached a body, verbatim.
const STALE_PROVENANCE =
  "Provenance: head 610b38c0a8940765c756aa8d931ab191eab488af, tree 6b17cf91fef2d77765ce26235246081112c4fb4d, patch-id 3df2fac38ee6d72a4a1d46c9c1fab1a611a909bc, range 2e4ce511..610b38c, 3 files changed, 58 insertions(+), 1 deletion(-).";
const STALE_HEADER = "Files changed, `git diff --name-status 2e4ce511..610b38c`:\n\n```\nM\tx\n```";
const CLEAN_HEADER = `Files changed, \`git diff --name-status ${BASE}..${HEAD.slice(0, 7)}\`:\n\n\`\`\`\nM\tapps/order-service/src/controllers/order/orders.ts\n\`\`\``;

const body = (over: Record<string, string> = {}) =>
  [
    `Row todo-01MAQ07N9G0RDZQFBA05PTNH2A: the payment word.`,
    ``,
    over.provenance ??
      `Provenance: head ${HEAD}, tree ${TREE}, patch-id ${PATCH}, range ${BASE}..${HEAD}, 4 files changed, 94 insertions(+), 3 deletions(-).`,
    ``,
    over.header ?? CLEAN_HEADER,
    ``,
    `### Signed`,
    ``,
    over.money ?? `Reviewed-by: money and security reviewer 2, head ${HEAD}, tree ${TREE}, patch-id ${PATCH}`,
    ``,
    `comment 8074928676`,
    ``,
    over.independent ?? `Reviewed-by: independent-reviewer, head ${HEAD}, tree ${TREE}, patch-id ${PATCH}`,
    ``,
    `comment 8074949838`,
    ``,
  ].join("\n");

describe("the body's shas", () => {
  it("passes a body whose every sha is the head, the base, the tree or the patch-id", () => {
    const { ok, problems } = checkBodyShas(body(), known);
    expect(problems).toEqual([]);
    expect(ok).toBe(true);
  });

  it("reds a provenance line left naming an earlier head", () => {
    const { ok, problems } = checkBodyShas(body({ provenance: STALE_PROVENANCE }), known);
    expect(ok).toBe(false);
    expect(problems.map((p: any) => p.kind)).toContain("STALE_SHA");
    expect(problems[0].message).toContain("610b38c0");
  });

  it("reds a file-list header whose range ends at an earlier head", () => {
    const { ok, problems } = checkBodyShas(body({ header: STALE_HEADER }), known);
    expect(ok).toBe(false);
    expect(problems.map((p: any) => p.kind)).toContain("STALE_FILE_LIST_HEAD");
  });

  it("reds a stale provenance line appended below the signed heading", () => {
    // The shape an append leaves: the signature block is where the tail starts, so exempting
    // everything after the heading exempted this line. It is below both signatures, not on them.
    const { ok, problems } = checkBodyShas(`${body()}\n${STALE_PROVENANCE}\n`, known);
    expect(ok).toBe(false);
    expect(problems.map((p: any) => p.kind)).toContain("STALE_SHA");
    expect(problems[0].message).toContain("610b38c0");
  });

  it("reds a correct file-list header followed by a stale one", () => {
    const { ok, problems } = checkBodyShas(body({ header: `${CLEAN_HEADER}\n\n${STALE_HEADER}` }), known);
    expect(ok).toBe(false);
    expect(problems.map((p: any) => p.kind)).toContain("STALE_FILE_LIST_HEAD");
    expect(fileListRanges(body({ header: `${CLEAN_HEADER}\n\n${STALE_HEADER}` })).length).toBe(2);
  });

  it("reds a stale file-list header appended below the signed heading", () => {
    // The reviewer's third measurement: a header appended at the end of the body. Rule 2 has to
    // bite wherever the line sits, and a header line is not a verdict line either, so the
    // exemption cannot reach it however the body was assembled.
    const { ok, problems } = checkBodyShas(
      `${body({ header: "no file list above the signed heading" })}\n${STALE_HEADER}\n`,
      known,
    );
    expect(ok).toBe(false);
    expect(problems.map((p: any) => p.kind)).toContain("STALE_FILE_LIST_HEAD");
  });

  it("lets a reviewer's line name the head it signed, even when it is not the head being merged", () => {
    const { ok } = checkBodyShas(
      body({ money: `Reviewed-by: money and security reviewer 2, head 8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e` }),
      known,
    );
    expect(ok).toBe(true);
  });

  it("lets a superseded line name the thing a refusal was about, which is never this head", () => {
    // The verdict gate asks a body to account for a refusal about an earlier head with a
    // `Superseded:` line naming it. That sha is not the head being merged by construction, so
    // without this the check refuses the shape the gate now requires - the clearing written on its
    // own paragraph, which is how a person writes it. A blank line sits between the two lines on
    // purpose: directly under the refusal, the continuation rule already excused it, and a fixture
    // in that shape passes with the old regex and holds nothing.
    const { ok } = checkBodyShas(
      body({ money: `Refused-by: money and security reviewer 2, patch-id 8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e\n\nSuperseded: patch-id 8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e` }),
      known,
    );
    expect(ok).toBe(true);
  });

  // The narrowing, both arms in one case: the same paragraph reds under a `Superseded:` line and
  // passes under a `Reviewed-by:` one, which is the whole difference the rule is. The count is the
  // other half - the note's own patch-id has to stay excused while the paragraph's copy of it does
  // not, and a case that only asserted "some STALE_SHA" would pass with either exemption deleted.
  it("excuses a Superseded line and nothing under it, where the same paragraph passes under a signature", () => {
    const paragraph =
      `**This head supersedes \`8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e\`.** The rebase left the three files byte-identical, and the earlier line at that head is superseded by this one.`;

    const underNote = checkBodyShas(
      body({ money: `Superseded: patch-id 8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e\n\n${paragraph}` }),
      known,
    );
    expect(underNote.ok).toBe(false);
    const stale = underNote.problems.filter((p: any) => p.kind === "STALE_SHA");
    expect(stale.length).toBe(1);
    expect(stale[0].message).toContain("This head supersedes");

    const underSignature = checkBodyShas(
      body({
        money: `Reviewed-by: money and security reviewer 2, head ${HEAD}, tree ${TREE}, patch-id ${PATCH}\n\n${paragraph}`,
      }),
      known,
    );
    expect(underSignature.ok).toBe(true);
  });

  // The third statement of the early branch, and the one no case held. A note that lands inside a
  // signature's block has to END that block, or the signature's excuse runs past the note and
  // covers the paragraph under it - which is the thing the comment beside the line says cannot
  // happen. Dropping `inVerdict = false` leaves every other case green and turns this body into
  // `ok: true` with no problems at all.
  it("ends a signature's block at a Superseded note, so the paragraph under the note is not excused", () => {
    const signature = `Reviewed-by: money and security reviewer 2, head ${HEAD}, tree ${TREE}, patch-id ${PATCH}`;
    const note = "Superseded: patch-id 8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e";
    const paragraph =
      "**The earlier line named `8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e`.** It is superseded by the note above.";

    const { ok, problems } = checkBodyShas([signature, "", note, "", paragraph].join("\n"), known);

    expect(ok).toBe(false);
    const stale = problems.filter((p: any) => p.kind === "STALE_SHA");
    expect(stale.length).toBe(1);
    expect(stale[0].line).toBe(5);
  });

  it("does not read a comment id as a sha", () => {
    const tokens = shaTokens(body());
    expect(tokens.some((t: any) => t.token === "8074928676")).toBe(false);
    expect(tokens.some((t: any) => t.token === HEAD)).toBe(true);
  });

  it("finds every file-list range, and says nothing when there is none", () => {
    expect(fileListRanges(body())[0].head).toBe(HEAD.slice(0, 7));
    expect(fileListRanges("a body with no file list")).toEqual([]);
  });

  // The shape both lanes wrote on 27 Dec, and the reason the block rule changed: a signature, then
  // the paragraphs saying what was measured and what could not be seen. A blank line between them
  // is how a person writes it, and the old rule refused exactly that.
  it("excuses a reviewer's later paragraphs, which is where the reasons live", () => {
    const { ok } = checkBodyShas(
      body({
        money:
          `Reviewed-by: money and security reviewer 2, head ${HEAD}, tree ${TREE}, patch-id ${PATCH}, range ${BASE}..${HEAD}\n\n` +
          `**This head supersedes \`8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e\`.** The rebase left the three files byte-identical, and the earlier line at that head is superseded by this one.`,
      }),
      known,
    );
    expect(ok).toBe(true);
  });

  it("still reds a stale sha in the prose between sections, because a heading ends the block", () => {
    // The excused block ends at the next heading. Without that, the block would be the tail of the
    // body - which is where an appended edit lands, and the failure the first version was written
    // for.
    const { ok } = checkBodyShas(
      `${body()}\n\n## Head\n\nhead \`8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e\`, tree ${TREE}, patch-id ${PATCH}.\n`,
      known,
    );
    expect(ok).toBe(false);
  });

  it("still reds a stale file-list head inside a verdict block", () => {
    const { ok } = checkBodyShas(
      body({ money: `Reviewed-by: money and security reviewer 2, head ${HEAD}\n\nFiles changed, \`git diff --name-status ${BASE}..8b28dfa2\`:` }),
      known,
    );
    expect(ok).toBe(false);
  });

  // A verdict's own three values stopped being excused with the rest of its line. A prefix, or a
  // sha the clone does not hold, is a signature nobody can check, and skipping it was the hole the
  // block rule would otherwise have widened.
  it("refuses a verdict whose own head is a prefix, because a signature names the object exactly", () => {
    const { ok, problems } = checkBodyShas(
      body({ money: `Reviewed-by: money and security reviewer 2, head ${HEAD.slice(0, 7)}, tree ${TREE}, patch-id ${PATCH}` }),
      known,
    );
    expect(ok).toBe(false);
    expect(problems.map((p: any) => p.kind)).toContain("VERDICT_FIELD_NOT_A_SHA");
  });

  it("refuses a verdict whose own head is not a commit in the clone, when the caller can check", () => {
    const resolves = (sha: string, kind: string) => kind === "commit" && sha === HEAD;
    const missing = checkBodyShas(
      body({ money: `Reviewed-by: money and security reviewer 2, head 8b28dfa20fe812bab56ebaf8ba4909b4f4c9f81e` }),
      known,
      { resolves },
    );
    expect(missing.ok).toBe(false);
    expect(missing.problems.map((p: any) => p.kind)).toContain("VERDICT_HEAD_UNRESOLVED");

    const present = checkBodyShas(body(), known, { resolves });
    expect(present.ok).toBe(true);
  });

  // A fenced block is quoted evidence only when it carries the command that produced it AND that
  // command names a pull other than this one. Three arms, and the third is the one that is easy to
  // write by accident: a fence whose command names THIS pull is the body quoting itself, so its shas
  // are this body's claim.
  // The command goes inside the fence, because the rule is that the same fence carries the line that
  // produced the output beside it.
  const QUOTED = (command: string) =>
    `${body()}\n\n\`\`\`\n${command}\ncheck-body-shas: pull #2835, head 8b28dfa2, base 610b38c0 - 40 sha token(s).\n\`\`\`\n`;

  it("excuses a fenced block that carries the command naming another pull, because that is quoted evidence", () => {
    const { ok } = checkBodyShas(QUOTED("$ node scripts/check-body-shas.mjs --pull 2835"), known, { pull: "2841" });
    expect(ok).toBe(true);
  });

  it("does not excuse the same shas in a fence with no command line, because then they are this body's claim", () => {
    const { ok } = checkBodyShas(QUOTED("The run printed:"), known, { pull: "2841" });
    expect(ok).toBe(false);
  });

  it("treats every fence as this body's claim when it was given no pull, and says why", () => {
    // The row this case exists for: a caller that is not the CLI forgets the pull, and before this
    // every fence naming a pull was exempt - so the checker answered ok over a body it had not read.
    // Both halves are asserted: the fence is no longer evidence, and the failure names the missing
    // pull rather than reporting a stale sha with no explanation.
    const { ok, problems } = checkBodyShas(QUOTED("$ node scripts/check-body-shas.mjs --pull 2835"), known, {});
    expect(ok).toBe(false);
    expect(problems.map((problem: any) => problem.kind)).toContain("PULL_REQUIRED");
    expect(problems.map((problem: any) => problem.kind)).toContain("STALE_SHA");
  });

  it("quotes no fence at all when the pull is missing, and quotes the same fence once it is given", () => {
    const withPull = "$ node scripts/check-body-shas.mjs --pull 2835";
    expect(quotedFences(QUOTED(withPull), undefined).size).toBe(0);
    expect(quotedFences(QUOTED(withPull), "").size).toBe(0);
    // The control: the same fence is quoted evidence once the checker knows which pull it is on.
    expect(quotedFences(QUOTED(withPull), "2841").size).toBeGreaterThan(0);
  });

  it("does not let a second fence inherit the first fence's pull", () => {
    // Two fences: the first carries the command naming another pull, the second has no command line
    // and carries a sha. The pulls named inside a fence are per-fence, so the second fence's sha is
    // this body's claim and has to be reported. Without the reset between fences the second one
    // inherits `--pull 2835` and is exempted - and every case in this file stayed green, which is
    // why this one exists.
    const twoFences = `${QUOTED("$ node scripts/check-body-shas.mjs --pull 2835")}\n\`\`\`\nthe second run printed 8b28dfa2\n\`\`\`\n`;
    const { ok, problems } = checkBodyShas(twoFences, known, { pull: "2841" });
    expect(ok).toBe(false);
    expect(problems.some((problem: any) => problem.kind === "STALE_SHA" && /8b28dfa2/.test(problem.message))).toBe(
      true,
    );
  });

  it("does not excuse a fence whose command names this pull, because a body quoting itself is claiming", () => {
    const { ok } = checkBodyShas(QUOTED("$ node scripts/check-body-shas.mjs --pull 2841"), known, { pull: "2841" });
    expect(ok).toBe(false);
  });

  it("exempts nothing when the fence never closes, because the tail of a body is where an appended edit lands", () => {
    // The first version's hole, in its other costume: a fence that runs to the end of the body would
    // make the exemption the tail. An unclosed fence closes nothing, so nothing in it is excused.
    const unclosed = `${body()}\n\n\`\`\`\n$ node scripts/check-body-shas.mjs --pull 2835\ncheck-body-shas: head 8b28dfa2, base 610b38c0.\n`;
    const { ok } = checkBodyShas(unclosed, known, { pull: "2841" });
    expect(ok).toBe(false);
  });

  it("keeps reading a file-list range inside a quoted fence, so the fence exemption is about shas only", () => {
    // The two rules are separate on purpose: the sha rule excuses quoted evidence, and the file-list
    // rule reads every range in the body whichever fence it sits in. A stale range in a quoted fence
    // is still a stale range.
    const fencedRange = `${body()}\n\n\`\`\`\n$ node scripts/check-body-shas.mjs --pull 2835\nFiles changed, \`git diff --name-status 610b38c0..8b28dfa2\`:\n\`\`\`\n`;
    const { ok, problems } = checkBodyShas(fencedRange, known, { pull: "2841" });
    expect(ok).toBe(false);
    expect(problems.map((p: any) => p.kind)).toContain("STALE_FILE_LIST_HEAD");
  });

  it("asks nothing of the tree or the patch-id beyond their shape, because only one of them is an object", () => {
    // The tree and the patch-id are whole shas or they are not, and that is the whole check: the head
    // resolving plus the range's own patch-id already pin the content, and a patch-id is computed
    // from a diff rather than stored, so there is nothing in git to resolve. The predicate below
    // fails the case if the checker asks it about anything but a commit.
    const resolves = (sha: string, kind: string) => {
      expect(kind).toBe("commit");
      return sha === HEAD;
    };
    const { ok } = checkBodyShas(body(), known, { resolves });
    expect(ok).toBe(true);
  });
});

// The reviewer's line is usually a comment, not a body edit, and the body still names the head they
// signed - in prose, where no verdict block excuses it. Until the checker read the comments it refused
// that body for a reason the pull had already answered, and the red stayed until someone re-ran the
// job by hand. These three cases pin the accounting and the trust rule it rests on.
describe("the head a reviewer signed in a comment", () => {
  const SIGNED = "c3f31b24a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const prose = `The hand ran it at ${SIGNED} and the case passed there.\n\nReviewed-by: independent-reviewer, head ${HEAD}, base ${BASE}\n`;

  it("reds the body when nothing accounts for the sha, and passes once the reviewer's line does", () => {
    const before = checkBodyShas(prose, known, { pull: "3054", resolves: () => true });
    expect(before.ok).toBe(false);
    expect(before.problems.map((problem: any) => problem.kind)).toContain("STALE_SHA");

    const after = checkBodyShas(prose, known, { pull: "3054", resolves: () => true, signedValues: [SIGNED] });
    expect(after.ok).toBe(true);
  });

  it("reads a comment only from the write set, because a comment is not a wider trust level than the body", () => {
    const payload = [
      { author: { login: "owner" }, authorAssociation: "OWNER", body: "one" },
      { author: { login: "drive-by" }, authorAssociation: "NONE", body: "two" },
      { author: { login: "member" }, author_association: "MEMBER", body: "three" },
    ];
    const parsed = acceptedComments(payload);
    expect(parsed.accepted.map((comment: any) => comment.who)).toEqual(["owner", "member"]);
    expect(parsed.skipped).toBe(1);
  });

  it("answers null for a payload that is not a list, so the caller refuses it rather than reading no comments", () => {
    expect(acceptedComments({ nope: 1 })).toBeNull();
    expect(acceptedComments("nope")).toBeNull();
  });
});

describe("a comment's shas are a claim only when the comment opens a verdict block", () => {
  // #3154's first version checked every accepted comment, and on master that refused #3151 for its own
  // landing note: 19 problems across a body and nine comments, none of them about the head. A landing
  // note reads back a dozen blob shas path by path, and that is a person writing English. The rule is
  // the gate's own test - a review line under four columns of indentation, with the colon allowed a
  // space before it, opens a block; anything else is prose - and it is applied where the comments are
  // selected rather than at each reader, so no caller can check a comment's shas without answering it.
  // It was column-zero while the gate accepted two leading spaces and `Reviewed-by :`, which made a
  // comment in either shape a signature to one reader and invisible to the other.
  const blob = (n: number) => (`a${n.toString(16)}`).padEnd(7, "0") + "f".repeat(33);

  const LANDING_NOTE = [
    `**Landed** at ${BASE.slice(0, 7)} on master, tree ${TREE.slice(0, 7)}.`,
    "",
    "Read back path by path:",
    "",
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `- \`scripts/one-${n}.js\` ${blob(n)}`),
  ].join("\n");
  const STRAY = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

  it("does not read a landing note's blob shas, because a note opens no verdict block", () => {
    // The note on its own reds - twelve shas, none of them this head's change - so the case proves the
    // selection is what keeps it out of the run rather than an excuse inside the checker. Restore the
    // per-comment check without the review-line test and this is #3151 again.
    expect(checkBodyShas(LANDING_NOTE, known).problems).toHaveLength(12);
    expect(reviewComments([{ who: "the lane", body: LANDING_NOTE }])).toEqual([]);
  });

  it("still checks a comment that opens a verdict block, and names a sha that is not this cut", () => {
    // The narrowing must not blind the arm it was built for: a reviewer's comment is read, and a sha
    // in its prose - above the verdict line, so no block excuses it - still fails by name.
    const comment = {
      who: "a reviewer",
      body: `the diff also touched ${STRAY}\n\nReviewed-by: a reviewer, head ${HEAD}, tree ${TREE}, patch-id ${PATCH}`,
    };
    expect(reviewComments([comment])).toHaveLength(1);
    const { ok, problems } = checkBodyShas(comment.body, known, { signedValues: [HEAD, TREE, PATCH] });
    expect(ok).toBe(false);
    expect(problems.map((problem: { message: string }) => problem.message).join(" ")).toContain(STRAY);
  });
});

describe("the wiring, driven the way the command line drives it", () => {
  // A case that calls `reviewComments` proves the selection; it cannot see whether the selection is
  // what the script runs. That is how #3154 shipped a gate that refused #3151 for its landing note:
  // 31 of 31 cases were green with the per-comment check restored, because every one of them called a
  // library function and nothing ran the script. So this case runs the script, in a throwaway clone,
  // with no token and no network - `--body-file` and `--base` exist for it.
  const git = (dir: string, args: string[]) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();

  const repo = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "body-shas-wiring-"));
    git(dir, ["init", "-q", "."]);
    git(dir, ["config", "user.email", "gate@example.test"]);
    git(dir, ["config", "user.name", "gate"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "base"]);
    fs.writeFileSync(path.join(dir, "b.txt"), "two\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "mid"]);
    const mid = git(dir, ["rev-parse", "HEAD"]);
    const midTree = git(dir, ["rev-parse", "HEAD^{tree}"]);
    const midPatchId = spawnSync("bash", ["-lc", `git diff HEAD~1..HEAD | git patch-id --stable | awk '{print $1}'`], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(path.join(dir, "c.txt"), "three\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "head"]);
    const head = git(dir, ["rev-parse", "HEAD"]);
    const base = git(dir, ["rev-parse", "HEAD~1"]);
    const tree = git(dir, ["rev-parse", "HEAD^{tree}"]);
    const patchId = spawnSync("bash", ["-lc", `git diff ${base}..${head} | git patch-id --stable | awk '{print $1}'`], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim();
    return { dir, head, base, tree, patchId, mid, midTree, midPatchId };
  };

  const blob = (n: number) => (`a${n.toString(16)}`).padEnd(7, "0") + "f".repeat(33);

  // The script, driven the way CI drives it: no token, no network, every input a file.
  const runScript = (dir: string, body: string, comments: string, pull: string | null = "1") => {
    const { head, base } = repoShas(dir);
    return spawnSync(
      process.execPath,
      [
        path.join(__dirname, "../../scripts/check-body-shas.mjs"),
        ...(pull === null ? [] : ["--pull", pull]),
        "--body-file",
        path.join(dir, body),
        "--head",
        head,
        "--base",
        base,
        "--comments-file",
        path.join(dir, comments),
      ],
      { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" } },
    );
  };
  const repoShas = (dir: string) => ({
    head: git(dir, ["rev-parse", "HEAD"]),
    base: git(dir, ["rev-parse", "HEAD~1"]),
  });

  it("reads the landing note as prose and says how many comments it read as review lines", () => {
    // Mutated, this case reds: set `const reviewing = reviewComments(comments.accepted)` back to
    // `comments.accepted` and the run exits 1 with 14 problems, twelve of them the landing note's blob
    // prefixes - which is #3151 on master, measured. Restoring the wiring is what turns it green.
    const built = repo();
    fs.writeFileSync(
      path.join(built.dir, "body.txt"),
      `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, range ${built.base}..${built.head}, 1 file changed, 1 insertion.\n`,
    );
    const landingNote = [
      "**Landed** at ab0b2a4 on master, tree 6556ca7.",
      "",
      "Read back path by path:",
      "",
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `- \`scripts/one-${n}.js\` ${blob(n)}`),
    ].join("\n");
    fs.writeFileSync(
      path.join(built.dir, "comments.json"),
      JSON.stringify([
        { author: { login: "the lane" }, authorAssociation: "MEMBER", body: landingNote },
        {
          author: { login: "a reviewer" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: a reviewer, head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}`,
        },
      ]),
    );
    const result = spawnSync(
      process.execPath,
      [
        path.join(__dirname, "../../scripts/check-body-shas.mjs"),
        "--pull",
        "1",
        "--body-file",
        path.join(built.dir, "body.txt"),
        "--head",
        built.head,
        "--base",
        built.base,
        "--comments-file",
        path.join(built.dir, "comments.json"),
      ],
      // Scrubbed, because the whole point of the file flags is that this needs no token.
      { cwd: built.dir, encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" } },
    );

    expect(result.status).toBe(0);
    // The whole line, not the clause: a clause is the shape that let today's other overclaims through.
    expect(String(result.stderr)).toMatch(
      /^check-body-shas: pull #1, head [0-9a-f]{7}, base [0-9a-f]{7} - \d+ sha token\(s\) in the body, every one of them the head, the base, the tree, the patch-id, a value a reviewer signed or in a verdict block; 1 of 2 comment\(s\) read as review lines, 0 outside the write set; no file-list range to check\.$/m,
    );
    // And nothing from the landing note reached the report, which is the half the library case could
    // only assert about a function nobody was running.
    expect(String(result.stderr)).not.toContain("the lane:");
  });

  // The two shapes the selection and the gate disagreed about. The gate reads a review line under four
  // columns of indentation and allows a space before the colon; `verdictFields` reads column zero with
  // no space. A comment written in either shape was a signature to the gate and invisible here.
  const indented = (fields: string) => `  Reviewed-by: a reviewer, ${fields}`;

  it("reads an indented signature, and fails a dead sha in its prose", () => {
    // Mutated by putting the selection back to the column-zero test, the comment is dropped, the run
    // exits 0, and this case reds - which is the wiring, not the predicate, being the thing that broke.
    const built = repo();
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "comments.json"),
      JSON.stringify([
        {
          author: { login: "a reviewer" },
          authorAssociation: "MEMBER",
          body: `the diff also touched deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n\n${indented(`head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}`)}`,
        },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "comments.json");
    expect(result.status).toBe(1);
    expect(String(result.stderr)).toContain("1 review comment(s)");
    expect(String(result.stderr)).toContain("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  });

  it("names the coordinates it checked against, so a quoted line cannot read as its own", () => {
    // Measured on #3308 (run 53267575436, attempt 1): a body line naming shas that were not the pull's
    // was refused, and the message put that line's own words straight after "which is not the head,
    // the base, the tree or the patch-id" - so a reader saw the check appear to name the values it had
    // just rejected, and the lane went looking for a contradiction in the check instead of a stale
    // body. The coordinates are printed now, and the line is quoted as the line.
    const built = repo();
    const stale = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    fs.writeFileSync(path.join(built.dir, "body.txt"), `The earlier run is ${stale}.\n`);
    fs.writeFileSync(path.join(built.dir, "comments.json"), JSON.stringify([]));
    const result = runScript(built.dir, "body.txt", "comments.json");
    expect(result.status).toBe(1);
    const output = String(result.stdout) + String(result.stderr);
    expect(output).toContain("which is not this pull's head, base, tree or patch-id");
    expect(output).toContain(`Checked against head ${built.head}`);
    expect(output).toContain("The line says: The earlier run is");
  });

  it("excuses the head an indented signature names, so a body naming it is not refused", () => {
    // The other direction, and the one that needed the second half of the fix: `signedValues` was built
    // from `verdictFields`, so an indented signature excused nothing and a body naming the head it
    // signed was refused for a reason a reviewer had answered. Mutated by putting `signedValues` back
    // to `verdictFields`, this case reds with STALE_SHA.
    const built = repo();
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.mid}, tree ${built.midTree}, patch-id ${built.midPatchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "comments.json"),
      JSON.stringify([
        {
          author: { login: "a reviewer" },
          authorAssociation: "MEMBER",
          body: indented(`head ${built.mid}, tree ${built.midTree}, patch-id ${built.midPatchId}`),
        },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "comments.json");
    expect(result.status).toBe(0);
    expect(String(result.stderr)).toContain("1 of 1 comment(s) read as review lines");
  });

  it("does not excuse a fence when the offline form was given no pull", () => {
    // The offline form first handed the check `pull ?? "local"`, and `quotedFences` refuses an empty
    // pull for a reason it states: a checker that does not know which pull it is checking cannot call
    // any fence "about another pull", so with no pull no fence is quoted evidence. `"local"` is not
    // empty, so the guard was satisfied and defeated - every fence was excused and a fence's stray sha
    // was never read. Mutated back to the label, this case reds: exit 0 and `pull #null`.
    const built = repo();
    const fenced = (named: string) =>
      [
        `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.`,
        "",
        "```",
        `$ node scripts/check-body-shas.mjs --pull ${named}`,
        "check-body-shas: pull #" + named + " - it printed 1234567abcdef0123456789abcdef012345678",
        "```",
      ].join("\n");
    fs.writeFileSync(path.join(built.dir, "no-comments.json"), "[]");

    // No pull given: the fence is not quoted evidence, so its sha is this body's claim.
    fs.writeFileSync(path.join(built.dir, "body-fence.txt"), fenced("1"));
    const withoutPull = runScript(built.dir, "body-fence.txt", "no-comments.json", null);
    expect(withoutPull.status).toBe(1);
    expect(String(withoutPull.stderr)).toContain("PULL_REQUIRED");
    expect(String(withoutPull.stderr)).toContain("1234567abcdef0123456789abcdef012345678");

    // The same fence, naming a different pull than the one being checked, is quoted evidence.
    fs.writeFileSync(path.join(built.dir, "body-fence2.txt"), fenced("9999"));
    const withPull = runScript(built.dir, "body-fence2.txt", "no-comments.json", "1");
    expect(withPull.status).toBe(0);
  });

  // A reviewer whose cut is re-parented for a fast-forward cannot re-sign at the old head - the commit
  // is gone - so they re-derive the change and post a corrected line. Reading the superseded line as a
  // claim refused the pull the gate itself reads OK: #3298 at 02e94a28, corrected line 8299851905
  // pid-only, older line 8299760891 still naming 32c4d3e6. The check now compares the newest verdict
  // line per reviewer, by comment id.
  it("reads only a reviewer's newest line, so a superseded head does not refuse a corrected signature", () => {
    const built = repo();
    const dead = "0".repeat(40);
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "two-lines.json"),
      JSON.stringify([
        { id: 8299760891, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, head ${dead}\n` },
        { id: 8299851905, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${built.patchId}\n` },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "two-lines.json");
    expect(result.status).toBe(0);
    expect(String(result.stderr)).not.toContain("VERDICT_HEAD_UNRESOLVED");
  });

  it("orders a gh-shaped payload by arrival time, whose ids are node id strings rather than numbers", () => {
    // The shape `gh pr view --json comments` really produces: `id` is `IC_kwDO...`, and `Number()` of
    // that is NaN, so an id-ordered rule kept the first line it met - #3304's refusal, reproduced.
    const built = repo();
    const dead = "0".repeat(40);
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "gh-shaped.json"),
      JSON.stringify([
        {
          id: "IC_kwDOPGWCHM8AAAAB7s6lEg",
          createdAt: "2027-01-02T07:10:08Z",
          author: { login: "the lane" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: the lane, head ${dead}\n`,
        },
        {
          id: "IC_kwDOPGWCHM8AAAAB7tGUVw",
          createdAt: "2027-01-02T07:22:07Z",
          author: { login: "the lane" },
          authorAssociation: "MEMBER",
          body: `Reviewed-by: the lane, patch-id ${built.patchId}\n`,
        },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "gh-shaped.json");
    expect(result.status).toBe(0);
    expect(String(result.stderr)).not.toContain("VERDICT_HEAD_UNRESOLVED");
  });

  it("orders a payload that carries no comment ids by position, which is the shape the workflow feeds", () => {
    // `gh pr view --json comments --jq '[.comments[] | {author, authorAssociation, body}]'` carries no
    // id, so the id-ordered rule had nothing to order by and kept the first line it met: #3304's
    // re-signed pull was refused on the reviewer's superseded pid for exactly this. Same two lines as
    // the case above, with the ids dropped, older first - the corrected line is the last one.
    const built = repo();
    const dead = "0".repeat(40);
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "no-ids.json"),
      JSON.stringify([
        { author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, head ${dead}\n` },
        { author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${built.patchId}\n` },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "no-ids.json");
    expect(result.status).toBe(0);
    expect(String(result.stderr)).not.toContain("VERDICT_HEAD_UNRESOLVED");
  });

  it("takes the newest by id even when the array lists it first, so arrival order cannot decide it", () => {
    // The property the whole change rests on, and the one nothing held: every other fixture lists the
    // older comment first, so "the last one in the array wins" passed all of them. The order the API
    // returns comments in is not the property being relied on - the id is - and this case is the pair
    // to the one above: same two comments, reversed, and the pid-only line still wins.
    const built = repo();
    const dead = "0".repeat(40);
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "newest-first.json"),
      JSON.stringify([
        { id: 8299851905, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${built.patchId}\n` },
        { id: 8299760891, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, head ${dead}\n` },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "newest-first.json");
    expect(result.status).toBe(0);
    expect(String(result.stderr)).not.toContain("VERDICT_HEAD_UNRESOLVED");
  });

  it("still refuses when the newest line names a head this clone cannot resolve", () => {
    // The other direction, and the reason the change cannot quietly disable the check: a stale head on
    // the line the reviewer is standing behind now is exactly what the rule is for.
    const built = repo();
    const dead = "0".repeat(40);
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "newest-dead.json"),
      JSON.stringify([
        { id: 8299760891, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, patch-id ${built.patchId}\n` },
        { id: 8299851905, author: { login: "the lane" }, authorAssociation: "MEMBER", body: `Reviewed-by: the lane, head ${dead}\n` },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "newest-dead.json");
    expect(result.status).toBe(1);
    expect(String(result.stderr)).toContain("COMMENT_VERDICT_HEAD_UNRESOLVED");
    expect(String(result.stderr)).toContain(dead);
  });

  it("is per reviewer, so another lane's newer line does not excuse a stale one", () => {
    // The boundary of the rule. "Newest line" is newest per reviewer, not newest on the pull: a lane
    // that signed a head the clone cannot hold is a finding however recently someone else signed.
    const built = repo();
    const dead = "0".repeat(40);
    fs.writeFileSync(path.join(built.dir, "body.txt"), `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.\n`);
    fs.writeFileSync(
      path.join(built.dir, "two-lanes.json"),
      JSON.stringify([
        { id: 8299760891, author: { login: "lane one" }, authorAssociation: "MEMBER", body: `Reviewed-by: lane one, head ${dead}\n` },
        { id: 8299851905, author: { login: "lane two" }, authorAssociation: "MEMBER", body: `Reviewed-by: lane two, patch-id ${built.patchId}\n` },
      ]),
    );
    const result = runScript(built.dir, "body.txt", "two-lanes.json");
    expect(result.status).toBe(1);
    expect(String(result.stderr)).toContain("COMMENT_VERDICT_HEAD_UNRESOLVED");
  });

  it("does not open a block for a signature indented four columns, which is a quotation", () => {
    // The other side of the boundary the rule is about. Two columns is a signature and four is a
    // quotation, and a boundary with only one side tested is not a boundary: delete
    // `indentColumns(line) < 4` from `isReviewLine` and the two-column cases still pass, because a
    // two-column line is a review line either way. This case is the one that reds when the boundary
    // goes - the four-column line opens no block, so the sha in its prose is a finding rather than an
    // excused value.
    const built = repo();
    fs.writeFileSync(
      path.join(built.dir, "body.txt"),
      [
        `Provenance: head ${built.head}, tree ${built.tree}, patch-id ${built.patchId}, 1 file changed.`,
        "",
        `    Reviewed-by: a reviewer, head ${built.head}`,
        "",
        "and also deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(built.dir, "no-comments.json"), "[]");
    const result = runScript(built.dir, "body.txt", "no-comments.json");
    expect(result.status).toBe(1);
    expect(String(result.stderr)).toContain("STALE_SHA");
    expect(String(result.stderr)).toContain("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  });
});

// A comment written by a browser edit box carries a CR at every line ending. In JavaScript `.` does not
// match a line terminator and `$` does not match before one, so with the old pattern the line did not
// read as a review line at all: this filter dropped the whole comment as prose and its shas were never
// checked. Three comments across two pulls were written that way (row 4533).
describe("a comment written with CRLF endings", () => {
  it("is not dropped as prose, so its shas are checked", () => {
    const body = "Reviewed-by: a lane, head deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\r\n";
    const accepted = acceptedComments([
      { author: { login: "a-lane" }, authorAssociation: "MEMBER", body },
    ]);
    expect(accepted).not.toBeNull();
    expect(reviewComments(accepted!.accepted)).toHaveLength(1);
  });
});
