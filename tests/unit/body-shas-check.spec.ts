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
const { acceptedComments } = require("../../scripts/lib/review-comments.js");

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
