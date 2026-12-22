// The shape rule the pre-push hook applies to every subject in a push range: one `(#<digits>)` at
// the end, and nothing else. It is the half of `check-commit-identity.js` that can run before a pull
// exists, so it is the half that catches the commit which made master's `identity` red on 22 Dec -
// a subject that named no pull at all, pushed and landed because nothing looked at the shape.
//
// The rule stops short of the truth on purpose: a subject that names the wrong pull has the shape
// and passes here. That is the post-push gate's job, and the case below pins the boundary so a later
// reader cannot take this gate for the one that verifies numbers.
const { subjectShapeProblems } = require("../../scripts/lib/commit-subject-shape.js");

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
    expect(subjectShapeProblems("session: a repair (#2582)")).toEqual([]);
  });
});
