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
 */
function subjectShapeProblems(subject, { requirePullReference = true } = {}) {
  // The first line is taken here rather than trusted from the caller. `%s` gives the subject and
  // `%B` gives the whole message, and the two are one character apart in a format string: a hook
  // that changed one for the other would move every reference in a body into this comparison. A
  // rule whose correctness depends on every caller passing the right format is a rule with an
  // unstated precondition, and this one is cheap to make unconditional.
  const line = String(subject ?? "").split("\n")[0];
  const problems = [];
  const references = line.match(ANY_REFERENCE) ?? [];

  if (references.length === 0) {
    // A push happens before the pull exists, so a caller at pre-push time asks for the shape
    // without the number and this is not a problem there. Everything else about the shape is
    // knowable at commit time, and stays checked.
    if (requirePullReference) problems.push(`subject does not end in (#<pr number>): "${line}"`);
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

/**
 * Does this subject name this pull, and nothing else?
 *
 * The half of the rule a push cannot check and a pull can: the number exists once the pull does.
 * `check-body-file-list.mjs` runs it against the pull it is reading, which is the first place both
 * the number and the commits are in hand at once.
 */
function subjectNamesPull(subject, pull) {
  const line = String(subject ?? "").split("\n")[0];
  // A second reference anywhere is refused here as well as at pre-push, so this half holds the rule
  // on its own rather than relying on the other arm to catch it: "(#2641) (#2642)" ends in the right
  // number and names two pulls, and whichever a reader takes is a guess. The two halves are each
  // sufficient rather than jointly sufficient - the day the pre-push arm is dropped for being
  // annoying, this one does not open a hole.
  const references = line.match(ANY_REFERENCE) ?? [];
  if (references.length > 1) {
    return `subject carries ${references.length} pull references (${references.join(", ")}): "${line}"`;
  }
  const match = REFERENCE_AT_END.exec(line);
  if (!match) return `subject does not end in (#<pr number>): "${line}"`;
  if (String(match[1]) !== String(pull)) {
    return `subject names (#${match[1]}) and this is pull #${pull}: "${line}"`;
  }
  return null;
}

module.exports = { subjectShapeProblems, subjectNamesPull, REFERENCE_AT_END };
