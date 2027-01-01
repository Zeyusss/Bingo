// The range the identity step measured, as a value.
//
// `check-commit-identity.js --ci` prints a sentence a person reads:
//
//   check-commit-identity: 3 commit(s) in <merge-base>..<head> ok, counted against <base>
//
// The step after it needs the range, and until now it lifted it out of that sentence with a `sed`.
// That makes the wording of a human-readable line a contract nothing states: changing a word is a
// breaking change to a check, and the break arrives as "the identity step reported no range, so
// this measured nothing" - a claim about the measurement, over a log that says exactly what
// happened.
//
// So the range travels between the steps as a step output, and this file is the fallback for a run
// whose output the job could not read. When it cannot lift a range it returns the line it read, so
// the caller can name that line rather than report a parse failure in the voice of a measurement
// failure.
//
// Every range `check-commit-identity.js` builds uses two dots - the merge base with the head on a
// pull request, the event's before and after on a push. The reader accepts any single token around
// the dots and does not depend on which form a caller printed.
const IDENTITY_RANGE = /\bcommit\(s\) in (\S*\.\.\S*) ok\b/;

/** The range from an identity log's text, plus the line it was read from or the last line it holds. */
const rangeFromIdentityLog = (text) => {
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  for (const line of [...lines].reverse()) {
    const match = IDENTITY_RANGE.exec(line);
    if (match) return { range: match[1], line };
  }
  return { range: "", line: lines.length > 0 ? lines[lines.length - 1] : "" };
};

module.exports = { IDENTITY_RANGE, rangeFromIdentityLog };
