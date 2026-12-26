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
const { checkBodyShas, shaTokens, fileListRanges } = require("../../scripts/lib/body-shas.js");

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

  it("does not read a comment id as a sha", () => {
    const tokens = shaTokens(body());
    expect(tokens.some((t: any) => t.token === "8074928676")).toBe(false);
    expect(tokens.some((t: any) => t.token === HEAD)).toBe(true);
  });

  it("finds every file-list range, and says nothing when there is none", () => {
    expect(fileListRanges(body())[0].head).toBe(HEAD.slice(0, 7));
    expect(fileListRanges("a body with no file list")).toEqual([]);
  });
});
