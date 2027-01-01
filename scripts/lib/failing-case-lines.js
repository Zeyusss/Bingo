// The lines `tools/run-main-gates.mjs` prints under a FAIL, from the parser the workflows already
// use.
//
// It lives here rather than in the runner because the runner runs at import: reading it to test a
// formatter would run the whole main job. This is the part with a decision in it - what a failure
// says when the parser named a case, and what it says when the suite could not name its own case -
// and it is the part that printed `CASE  undefined` when the two were handled as one.
const { annotationsFor } = require("../name-failing-cases");

/** More than this and the runner prints a second wall of text; the step's own output has the rest. */
const MAX_CASES = 25;

/**
 * One line per failing case, and one sentence per spec the parser could not name a case in.
 *
 * `annotationsFor` returns five kinds: `case` (a `● <name>` block it read), `unnamed` (a `FAIL
 * <spec>` with no case block it recognises - the "1 failed of 101, unnamed" state), `summary`, the
 * flows runner's own, and `dropped` (a `FAIL <spec>` naming a spec this tree does not have). The
 * first two are printed here; the summary is the counts, which the caller prints anyway. `dropped`
 * is filtered out here for the same reason the check is opt-in: this function formats a log it was
 * handed and has no tree to check a name against, so the caller that reads a log beside a checkout
 * is the one that asks for the check and the one that says what it dropped.
 */
const caseLines = (output, flavour, { max = MAX_CASES } = {}) => {
  if (!flavour) return { lines: [], total: 0, named: false };
  const found = annotationsFor(output, flavour).filter((item) => item.kind === "case" || item.kind === "unnamed");
  const lines = [];
  for (const item of found.slice(0, max)) {
    if (item.kind === "case") {
      lines.push(`CASE  ${item.name}${item.why ? `: ${item.why}` : ""}`);
    } else {
      // Not a bare filename: this is the line a person reads when the suite could not name its own
      // case, and it has to say that rather than look like a case called `undefined`.
      lines.push(`CASE  ${item.file} - this spec failed and its output named no failing case the parser can read`);
    }
  }
  if (found.length > max) lines.push(`CASE  ... and ${found.length - max} more`);
  return { lines, total: found.length, named: found.length > 0 };
};

module.exports = { caseLines, MAX_CASES };
