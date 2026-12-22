// The parser behind scripts/check-body-file-list.mjs, driven on the lines it has to read.
//
// It shipped without a case the first time, and the reviewer found three holes by running it: a
// rename line matched nothing at all, a body quoting an earlier listing was refused for naming
// files it was only quoting, and a git call that threw exited 1 as a disagreement. The first two
// are pinned here; the third is a shape of the CLI rather than of these functions.
const {
  parseNameStatus,
  parseBodyFileList,
  compareFileLists,
  rowLineProblem,
} = require("../../scripts/lib/body-file-list.js");

const fence = "```";

describe("the listing a commit prints", () => {
  it("reads the tab-separated form git prints", () => {
    const paths = parseNameStatus("M\tsrc/a.ts\nA\tsrc/b.ts\nD\tsrc/c.ts\n");
    expect([...paths.entries()]).toEqual([
      ["src/a.ts", "M"],
      ["src/b.ts", "A"],
      ["src/c.ts", "D"],
    ]);
  });

  it("reads the space-separated form a body is written in", () => {
    // Every body this lane had already written used two spaces, and the tab-only parser named
    // nothing in any of them: a green that proved nothing rather than a red that said so.
    const paths = parseNameStatus("M  apps/user-ui/src/a.tsx\nA  tests/unit/b.spec.ts\n");
    expect([...paths.keys()]).toEqual(["apps/user-ui/src/a.tsx", "tests/unit/b.spec.ts"]);
  });

  it("reads a rename as both of its paths", () => {
    // `R069<TAB>old<TAB>new` is three fields, and the first matcher required exactly two - so a
    // renamed file entered neither side of the comparison: a body could omit it and pass, and a
    // body naming both paths was refused for naming files the head did not change.
    const paths = parseNameStatus("R069\tscripts/lib/old.js\tapps/svc/src/new.ts\n");
    expect(paths.get("scripts/lib/old.js")).toBe("R");
    expect(paths.get("apps/svc/src/new.ts")).toBe("R");
  });

  it("ignores a line that is not a listing", () => {
    const paths = parseNameStatus("some prose\ngit diff --name-status a b\nM  src/real.ts\n");
    expect([...paths.keys()]).toEqual(["src/real.ts"]);
  });
});

describe("the listing a body claims", () => {
  it("reads the block the body introduced with the command", () => {
    const body = `text\n\n${fence}\ngit diff --name-status aaa bbb\nM  src/a.ts\n${fence}\n`;
    const parsed = parseBodyFileList(body, "bbbbbbbb");
    expect([...parsed.paths.keys()]).toEqual(["src/a.ts"]);
  });

  it("does not read a block that is only quoting output", () => {
    // A body records what a re-cut took out by quoting the earlier listing, and a refusal it
    // printed. Neither is a claim about this head.
    // The quoted listing sits last, which is where a body puts it: the claim comes first and the
    // output it is arguing with comes after. Reading "the last block" rather than "the block that
    // names the head" is what made the reviewer's run refuse #2567's body for naming the file its
    // re-cut took out.
    const body = [
      "Its own list:",
      `${fence}`,
      "git diff --name-status aaa bbb",
      "M  src/a.ts",
      `${fence}`,
      "The check said:",
      `${fence}`,
      "check-body-file-list: the body and the head disagree",
      "    M  tests/unit/was-quoted.spec.tsx",
      `${fence}`,
    ].join("\n");
    const parsed = parseBodyFileList(body, "bbbbbbbb");
    expect([...parsed.paths.keys()]).toEqual(["src/a.ts"]);
  });

  it("reads the listing that names the head when a body carries two", () => {
    // Ordered the way a real body is: the head's own listing first, the earlier listing it is
    // arguing with at the bottom. The first version of this case put the head's block last, so
    // "last block wins" and "the block that names the head" picked the same one and deleting the
    // head rule left all eleven green - the reviewer found that, and this ordering is the fix.
    const body = [
      "Its own list:",
      `${fence}`,
      "git diff --name-status 92196c9a 2222222",
      "M  src/new-cut.ts",
      `${fence}`,
      "What it replaced:",
      `${fence}`,
      "git diff --name-status 939d6fd7c 1111111",
      "M  src/old-cut.ts",
      `${fence}`,
    ].join("\n");
    const parsed = parseBodyFileList(body, "2222222222");
    expect([...parsed.paths.keys()]).toEqual(["src/new-cut.ts"]);
  });

  it("answers no block rather than an empty claim when the body carries none", () => {
    const parsed = parseBodyFileList("a body with prose and no listing", "2222222");
    expect(parsed.block).toBeNull();
  });
});

describe("the two directions a body can be wrong in", () => {
  const actual = new Map([
    ["src/a.ts", "M"],
    ["tests/unit/new.spec.ts", "A"],
  ]);

  it("names a file the commit carries and the body does not", () => {
    const result = compareFileLists(actual, new Map([["src/a.ts", "M"]]));
    expect(result.agrees).toBe(false);
    expect(result.missingFromBody).toEqual(["tests/unit/new.spec.ts"]);
    expect(result.notInHead).toEqual([]);
  });

  it("names a file the body claims and the head does not change", () => {
    const result = compareFileLists(actual, new Map([...actual, ["src/gone.ts", "M"]]));
    expect(result.notInHead).toEqual(["src/gone.ts"]);
  });

  it("agrees when the two lists are the same", () => {
    expect(compareFileLists(actual, new Map(actual)).agrees).toBe(true);
  });
});

describe("the row line every body opens with", () => {
  it("passes a body whose first line names its row", () => {
    expect(rowLineProblem("Row 3666 (fix register)\n\nui-flows required: ...")).toBeNull();
    expect(rowLineProblem("Row todo-01MA9E56A82602MWAK1JCWRRN1\n\nmore")).toBeNull();
  });

  it("refuses a body that opens with anything else", () => {
    // #2564's body opened straight into a title, went to the reviewer and landed that way. A
    // convention that lives in a body is only as good as the reader who remembers it.
    const problem = rowLineProblem("# The review card's empty state gets the server's sentence\n");
    expect(problem).toContain("no row line");
    expect(problem).toContain("Row");
  });

  it("refuses an empty body for the same reason", () => {
    expect(rowLineProblem("")).toContain("no row line");
  });
});
