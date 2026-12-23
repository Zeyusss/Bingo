// The shape rule the pre-push hook applies to every subject in a push range: one `(#<digits>)` at
// the end, and nothing else. It is the half of `check-commit-identity.js` that can run before a pull
// exists, so it is the half that catches the commit which made master's `identity` red on 22 Dec -
// a subject that named no pull at all, pushed and landed because nothing looked at the shape.
//
// The rule stops short of the truth on purpose: a subject that names the wrong pull has the shape
// and passes here. That is the post-push gate's job, and the case below pins the boundary so a later
// reader cannot take this gate for the one that verifies numbers.
const { subjectShapeProblems, subjectNamesPull } = require("../../scripts/lib/commit-subject-shape.js");

describe("a commit subject's pull reference", () => {
  it("accepts one reference at the end", () => {
    expect(subjectShapeProblems("session: a malformed read is not a logout (#2582)")).toEqual([]);
  });

  it("refuses the subject that made master red - no reference at all", () => {
    const problems = subjectShapeProblems(
      "seller: the wallet read is invoked at its two other call sites, because its signature changed"
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("does not end in (#<pr number>)");
  });

  it("refuses two references, because whichever a reader takes is a guess", () => {
    const problems = subjectShapeProblems("ui: the cart button returns (#2571) (#2572)");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("2 pull references");
  });

  it("refuses a reference that is not at the end", () => {
    const problems = subjectShapeProblems("ui: the cart button returns (#2581) and the sheet too");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not at the end");
  });

  it("has the shape for a wrong number, and says so by passing it", () => {
    // The boundary: this gate does not know which pull is right, and a case that made it look as
    // though it did would be the same defect one level up.
    expect(subjectShapeProblems("session: something else entirely (#9999)")).toEqual([]);
  });

  it("reads only the first line, because a (#n) in the body is prose", () => {
    // A full message, not a subject: the reviewer drove this with a body carrying a second
    // reference and the function refused it, because it trusted the caller's `%s`. The first line
    // is taken inside the function now, so the title is true of a message as well as a subject.
    const message = [
      "session: a repair (#2582)",
      "",
      "The body explains the repair.",
      "",
      "Follows (#2571), which added the flag.",
    ].join("\n");
    expect(subjectShapeProblems(message)).toEqual([]);
    // And the same message with the reference missing from its first line still refuses.
    expect(subjectShapeProblems("session: a repair\n\nFollows (#2571)")).toHaveLength(1);
  });
});

describe("the half of the rule a push cannot check", () => {
  // A push happens before the pull exists, so the hook asks for the shape without the number
  // (`--allow-missing-pull`) and the number is refused where it first exists: by
  // check-body-file-list.mjs --pull, against the pull it is reading.
  it("does not refuse a subject with no number when the caller has not got one yet", () => {
    expect(subjectShapeProblems("replay: the summary states the test", { requirePullReference: false })).toEqual([]);
    // Everything else about the shape stays checked: two references are still two pulls claimed.
    expect(subjectShapeProblems("a (#1) b (#2)", { requirePullReference: false })).toHaveLength(1);
    expect(subjectShapeProblems("a (#1) b", { requirePullReference: false })).toHaveLength(1);
  });

  it("names the pull, and only the pull, when both are in hand", () => {
    expect(subjectNamesPull("replay: the summary states the test (#2642)", 2642)).toBe(null);
    expect(subjectNamesPull("replay: the summary states the test (#2641)", 2642)).toContain("names (#2641) and this is pull #2642");
    expect(subjectNamesPull("replay: the summary states the test", 2642)).toContain("does not end in (#<pr number>)");
    // Two references, the right one last: it ends in the number this pull is, and it still names
    // another pull before it. Refused here rather than left to the pre-push arm, so this half holds
    // the rule alone.
    expect(subjectNamesPull("replay: a thing (#2641) (#2642)", 2642)).toContain("carries 2 pull references");
  });
});
