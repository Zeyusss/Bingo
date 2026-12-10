// The list of statuses a withdrawal row may carry, read out of the module that defines it.
//
// Kept out of the runner so a spec can call it, the same way ledger-precheck-decision.js is: the
// runner does the reading of the database, this says which values are known.
//
// The list is parsed rather than copied, because a copy is a second place that decides which
// statuses exist and the two can disagree silently - which is the defect the diagnostic exists to
// find, one level up. The parsing is the fragile part, so it refuses three shapes instead of
// guessing at them:
//
//   - no `export const WITHDRAWAL_STATUSES` in the source;
//   - no closing `] as const`, which is what a truncated read looks like;
//   - a comment anywhere between the two, because a member that has been commented out parses
//     successfully and comes back missing, and a diagnostic that reports a known status as UNKNOWN
//     is worse than one that refuses to run: someone reads it at nine in the morning and goes
//     looking for rows that are fine.
//
// A well-formed literal that genuinely holds five entries parses to five. This cannot tell that
// from a literal that lost one, and it should not try: the six are the source of truth, and a
// status added to the list is a change someone makes on purpose.
const fs = require("node:fs");
const path = require("node:path");

const SOURCE = path.join(__dirname, "..", "..", "packages/utils/seller-withdrawal.ts");
const DECLARATION = "export const WITHDRAWAL_STATUSES";

/** The members of the literal in `text`, or a throw saying why it will not read it. */
const parseStatusList = (text) => {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("no source text to read WITHDRAWAL_STATUSES from");
  }
  const at = text.indexOf(DECLARATION);
  if (at < 0) throw new Error(`${DECLARATION} is not declared in the source`);
  const end = text.indexOf("] as const", at);
  if (end < 0) {
    throw new Error("WITHDRAWAL_STATUSES has no closing `] as const`, so its members cannot be read");
  }
  const block = text.slice(at + DECLARATION.length, end);
  if (block.includes("//") || block.includes("/*")) {
    throw new Error(
      "the WITHDRAWAL_STATUSES literal carries a comment inside it, so a member may be commented out: a partial list reports known statuses as UNKNOWN",
    );
  }
  const members = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  if (members.length === 0) {
    throw new Error("WITHDRAWAL_STATUSES parsed to no members; refusing to report every row as unknown");
  }
  return members;
};

/** The same, read from the real source file. */
const knownStatuses = () => {
  let text;
  try {
    text = fs.readFileSync(SOURCE, "utf8");
  } catch (error) {
    throw new Error(`could not read ${path.relative(path.join(__dirname, "..", ".."), SOURCE)}: ${error?.message ?? error}`);
  }
  return parseStatusList(text);
};

module.exports = { parseStatusList, knownStatuses, SOURCE, DECLARATION };
