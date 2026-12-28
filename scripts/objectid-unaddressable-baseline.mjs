// The rows the ObjectId migration cannot address, and the record of the ones a person has read and
// accepted.
//
// Why this is a file and an exit code rather than a count: migrate-string-objectids.mjs pushes the
// rows it cannot address into a list, print() is its only consumer, and report mode returned 0
// always - so a run over a database holding exactly that residue printed a line and reported
// success, and the number described the script's reach rather than the problem. Exiting non-zero
// whenever the list is non-empty is not available: one row is kept on purpose so
// check-objectid-columns.mjs has a real instance of the shape to red against, so that rule would be
// permanently red on a known-and-accepted row and would be switched off within a week.
//
// So the exit code carries the finding and a baseline carries the acceptance: exit 2 when a row is
// unaddressable and not recorded, 0 otherwise, 1 for a failure (a baseline that cannot be read, or
// an apply that could not write). The idiom is typecheck-specs.js's baseline, and it carries over
// with one change, because the population is not the same kind of thing. That baseline describes
// the spec tree: one tree, always present, so an entry that stops happening is a stale acceptance
// and it fails. This one describes whatever database the run is pointed at, and a run against a
// fresh test database has never seen the accepted row - so the comparison is one-directional.
// More than the baseline records is a finding; fewer is not, and the rows that were recorded and
// not seen are printed so a person can tell an empty database from a clean one. A rule that failed
// on an unrecorded-in-reverse row would make every run against every other database red.
//
// An entry is keyed by the row id, not by a count and not by the column. A count cannot tell "the
// accepted row is still there and a second one appeared" from "the accepted row was deleted and two
// new ones appeared" - the same reason the count guard's allow-list is keyed on the statement - and
// the column is the wrong key because what makes a row unaddressable is its own _id: a row with two
// string ObjectId columns is one unaddressable row listed twice, and one entry has to cover both.
//
// What this does not cover: it does not decide whether an accepted row should still be accepted -
// the entry's reason is the record of that decision, and nothing checks it. It cannot see a writer
// that starts producing the shape; it sees the rows, after the fact. And it says nothing about the
// rows the migration *can* address but chooses not to convert (a dangling reference, a column that
// is not 24-hex): those are skips, not residue, and they are printed by the migration itself.
//
// Usage as a check, given the rows a report produced:
//   node scripts/objectid-unaddressable-baseline.mjs --rows rows.json [--baseline file.json]
// The migration calls verdict() in-process; this CLI exists so the comparison has cases that run
// without a database.
import fs from "node:fs";
import path from "node:path";

/** The baseline that ships with the tree, resolved beside this file rather than from the cwd. */
export const DEFAULT_BASELINE = path.join(new URL(".", import.meta.url).pathname, "objectid-unaddressable.baseline.json");

/**
 * Whether the script can address a row by `{ _id: { $oid } }`. The test is the reply's shape, not
 * the text: an ObjectId comes back as `{ $oid: "..." }` and a string _id comes back as a string,
 * so a string of 24 hex characters is exactly as unaddressable as "not-a-hex-row-id" - and testing
 * the text alone called it addressable, which sent it into the convert plan where the write matched
 * 0 rows and the run failed with a message about the column.
 */
export const isAddressableId = (value) =>
  Boolean(value) && typeof value === "object" && typeof value.$oid === "string";

/** One entry per unaddressable row, however many columns it was found under. */
export const rowsFrom = (unaddressable) => {
  const byRow = new Map();
  for (const entry of unaddressable) {
    const rowId = String(entry.rowId);
    if (!byRow.has(rowId)) byRow.set(rowId, { rowId, label: entry.label, collection: entry.collection });
  }
  return [...byRow.values()];
};

/** The baseline as read from disk. A file that cannot be read or parsed is a failure, not a pass. */
export const readBaseline = (file = DEFAULT_BASELINE) => {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(parsed.rows)) throw new Error(`${file}: no rows array`);
  for (const entry of parsed.rows) {
    if (typeof entry.rowId !== "string" || entry.rowId.length === 0) throw new Error(`${file}: an entry has no rowId`);
    if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) throw new Error(`${file}: ${entry.rowId} has no reason`);
  }
  return parsed;
};

/** The comparison, in the one direction that is a fact about this database. */
export const verdict = ({ rows, baseline }) => {
  const recorded = new Set(baseline.rows.map((entry) => entry.rowId));
  const seen = new Set(rows.map((row) => row.rowId));
  return {
    unknown: rows.filter((row) => !recorded.has(row.rowId)),
    notSeen: baseline.rows.filter((entry) => !seen.has(entry.rowId)),
    code: rows.some((row) => !recorded.has(row.rowId)) ? 2 : 0,
  };
};

/**
 * The exit code a run ends on, from the two kinds of failure it can have - and they are not one
 * count.
 *
 * A reference column holding a string is a row to repair, and a run that found one measured
 * everything it set out to measure: exit 1. A residue arm that could not decide - an unaddressable
 * row this database has and the baseline does not record, or a baseline that cannot be read - is a
 * run whose answer is incomplete, and calling that "rows to repair" sent a person to go and fix rows
 * when the file that decides which rows are accepted was the problem. Exit 2 is the code this module
 * already answers for that (`verdict().code`, and the migration's own unaddressable arm); the guard
 * used to fold it into its finding count.
 *
 * Residue wins when both are present: a run cannot say the reference columns are clean while a row it
 * cannot address is unaccounted for, and a 1 would read as the smaller problem. Both are printed
 * either way - the code picks the first sentence a person reads, not which facts they get.
 */
export const exitCodeFor = ({ findings = 0, residue = 0 } = {}) =>
  residue > 0 ? 2 : findings > 0 ? 1 : 0;

/** What a person reads, in the same words wherever it is printed. */
export const verdictLines = ({ unknown, notSeen, code }, baselineFile) => {
  const lines = [];
  if (unknown.length > 0) {
    lines.push(`${unknown.length} unaddressable row(s) are not recorded in ${baselineFile}:`);
    for (const row of unknown) lines.push(`  ${row.rowId}${row.label ? ` (${row.label})` : ""}${row.collection ? ` in ${row.collection}` : ""}`);
    lines.push("Add one to that file with the reason it is accepted, or fix the row - the file is the record of a decision, not a mute button.");
  }
  if (notSeen.length > 0) {
    lines.push(`recorded in ${baselineFile} and not seen in this database: ${notSeen.map((entry) => entry.rowId).join(", ")}`);
  }
  lines.push(code === 2 ? "residue: exit 2" : "residue within the baseline");
  return lines;
};

const invokedDirectly = () => {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return entry === path.resolve(new URL(import.meta.url).pathname);
};

if (invokedDirectly()) {
  const args = process.argv.slice(2);
  const argOf = (flag, fallback) => {
    const at = args.indexOf(flag);
    return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
  };
  try {
    const rowsFile = argOf("--rows", null);
    if (!rowsFile) {
      console.error("usage: node scripts/objectid-unaddressable-baseline.mjs --rows rows.json [--baseline file.json]");
      process.exit(1);
    }
    const listed = JSON.parse(fs.readFileSync(rowsFile, "utf8"));
    const baselineFile = argOf("--baseline", DEFAULT_BASELINE);
    const result = verdict({ rows: rowsFrom(Array.isArray(listed) ? listed : (listed.unaddressable ?? [])), baseline: readBaseline(baselineFile) });
    for (const line of verdictLines(result, baselineFile)) console.log(line);
    process.exit(result.code);
  } catch (error) {
    console.error(error?.message ?? error);
    process.exit(1);
  }
}
