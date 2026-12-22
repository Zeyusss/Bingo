// The shape rule behind scripts/check-commit-identity-shape.mjs, kept here so a case can drive it
// without git, a clone or a pull number.
//
// Why it exists: `check-commit-identity.js` runs in CI, after the push, and it needs the pull number
// to exist before it can compare anything - so it cannot move into the pre-push hook as it stands.
// What can move is the shape: every subject in the push range ends in `(#<digits>)`. That catches
// the commit that made master's `identity` red on 22 Dec, whose subject named no pull at all, and it
// catches the two-subject case where a lane wrote a plausible number for the wrong pull. It does
// **not** check that the number is the right one; only the post-push gate has the event to do that.
//
// The rule is deliberately the same one the CI gate applies to the reference itself: one reference,
// at the end, digits only. Anything else is a subject a reader cannot trace to a pull.

const REFERENCE_AT_END = /\(#(\d+)\)\s*$/;
const ANY_REFERENCE = /\(#\d+\)/g;

/**
 * What is wrong with one subject, as a list of lines. Empty means the shape is right.
 *
 * `subject` is the commit's first line, not its whole message: a `(#n)` anywhere else is prose.
 *
 * `requireReference` is false for a caller judging a commit before its pull exists. The number is
 * assigned by GitHub when the pull is opened, so a cut cannot carry it and a gate that demanded it
 * pre-push demanded a forecast - which is how a plausible wrong number gets written. What the shape
 * can still say without the number is everything else: two references is a guess either way, and a
 * reference that is not at the end links the wrong text. The landing still requires the number, in
 * `check-commit-identity.js`, where it is known.
 */
function subjectShapeProblems(subject, { requireReference = true } = {}) {
  // The first line is taken here rather than trusted from the caller. `%s` gives the subject and
  // `%B` gives the whole message, and the two are one character apart in a format string: a hook
  // that changed one for the other would move every reference in a body into this comparison. A
  // rule whose correctness depends on every caller passing the right format is a rule with an
  // unstated precondition, and this one is cheap to make unconditional.
  const line = String(subject ?? "").split("\n")[0];
  const problems = [];
  const references = line.match(ANY_REFERENCE) ?? [];

  if (references.length === 0) {
    if (requireReference) problems.push(`subject does not end in (#<pr number>): "${line}"`);
    return problems;
  }

  if (references.length > 1) {
    // Two numbers in one subject is two pulls claimed for one commit, and whichever a reader takes
    // is a guess.
    problems.push(`subject carries ${references.length} pull references (${references.join(", ")}): "${line}"`);
    return problems;
  }

  if (!REFERENCE_AT_END.test(line)) {
    // One reference, but not at the end: something after it reads as part of the subject and the
    // link GitHub makes lands on the wrong text.
    problems.push(`subject's (#<pr number>) is not at the end: "${line}"`);
  }

  return problems;
}

module.exports = { subjectShapeProblems, REFERENCE_AT_END };
