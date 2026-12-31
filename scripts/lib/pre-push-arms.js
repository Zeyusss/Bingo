// What each arm of the pre-push hook actually did, read from the gate's own record.
//
// The hook separates two greens: "the gate compiled this branch's files and found no error" and
// "the gate had nothing to check". Both exit 0, so until now the hook told them apart by matching
// the gate's prose - `/NOTHING TO CHECK/i` on the spec gate's output and `/nothing to check/i` on
// the app gate's. That is a reader that depends on a sentence. Reword either gate's skip line,
// which is the edit a gate's output gets for free the first time somebody tidies it, and the hook
// reports "checked, no error" for an arm that looked at nothing: the same defect the hook was
// written to close, one layer out.
//
// The evidence files are the signal. Both gates already write one (`--evidence-out`), because a
// CI step reads what they compiled rather than inferring it from a status: the spec gate writes
// `{ base, head, files, ran }`, the app gate `{ base, head, apps, reason }`. The hook reads the
// same files, and this module is the one place that decides what an (exit code, evidence) pair
// means.
//
// Four answers, and the last one is the point:
//
//   checked           the gate measured something and reported no error
//   nothing-to-check  the gate measured nothing, and its own record says so
//   not-applicable    the app gate's exit 3: a changed path no project owns
//   unclassified      not a pair this module knows - no evidence, evidence for another diff or with
//                     no head on it, a reason it does not recognise, an exit code outside 0/1/2/3
//
// `unclassified` is never a pass. A reader that treats an unfamiliar answer as clean is the defect
// above wearing a different shape, so the caller refuses on it and names the arm and the reason.
// The direction matters as much as the refusal: a gate that grows a new `reason` is unclassified
// until this table learns it, while a gate that grows a new sentence is invisible to a matcher.
const fs = require("node:fs");

// Each gate's record, as predicates over the fields it writes - not a copy of its wording. `files`
// and `apps` are the sets the gate says it compiled, so an empty one is a measurement of nothing
// and is read as a skip rather than as a clean run.
const RECORDS = {
  specs: {
    checked: (record) => record.ran === true && Array.isArray(record.files) && record.files.length > 0,
    nothingToCheck: (record) =>
      record.ran === false || (record.ran === true && Array.isArray(record.files) && record.files.length === 0),
  },
  apps: {
    // The set matters as much as the reason. Until row 4333 this asked for `reason === "measured"`
    // alone, where the specs arm asks for a non-empty `files`, so an empty plan would have been a
    // green on this arm - and the header above says an empty set is a measurement of nothing. It
    // cannot bite today only because the gate writes `no-changed-path` or `no-importing-project`
    // before it can write `measured` with nothing in it, which is the rule holding by the order of
    // two returns rather than by its own condition.
    checked: (record) => record.reason === "measured" && Array.isArray(record.apps) && record.apps.length > 0,
    nothingToCheck: (record) =>
      record.reason === "no-changed-path" ||
      record.reason === "no-importing-project" ||
      (record.reason === "measured" && Array.isArray(record.apps) && record.apps.length === 0),
  },
};

/** The record a gate wrote, or null when there is nothing there this file can read. */
const readRecord = (file) => {
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
};

/** The fields of a record this module reads, for a refusal that says what it saw. */
const describe = (record) => {
  const parts = [];
  if ("ran" in record) parts.push(`ran=${JSON.stringify(record.ran)}`);
  if (Array.isArray(record.files)) parts.push(`${record.files.length} compiled file(s)`);
  if ("reason" in record) parts.push(`reason=${JSON.stringify(record.reason)}`);
  if (Array.isArray(record.apps)) parts.push(`${record.apps.length} compiled project(s)`);
  return parts.length > 0 ? parts.join(", ") : "no field this module reads";
};

/** The detail behind a skip, so the hook's line says which kind of "nothing" this was. */
const skipDetail = (gate, record) => {
  if (gate === "specs") {
    return record.ran === false
      ? "no spec file changed"
      : "the compiler included none of the changed specs";
  }
  if (record.reason === "no-importing-project") return "a changed spec whose imports belong to no project";
  if (record.reason === "measured") return "the gate measured no project";
  return "no changed path under apps/ or packages/";
};

// The caller's own head, when it could not be read. A sentinel rather than `null`, because a falsy
// head was the hole row 4335 was filed on: the comparison below used to read `if (head && ...)`, so a
// run that could not name its own head skipped it and the arm came out `checked` over a record that
// may have been for another commit - the record's head was required by row 4334 and the caller's was
// not. A value the comparison cannot skip is the fix: the caller passes this instead of `null`, and
// `classifyArm` refuses it before it compares anything.
//
// The row's other shape - a stated refusal in the caller, exiting on a failed `rev-parse` - was not
// taken. One place decides what an (exit code, evidence) pair means, and a caller that exits on its
// own read is a second place deciding it; it is also the block-on-its-environment shape this hook's
// callers rule out elsewhere. What the caller owes this module is what it read, and "it could not
// read its own head" is a value it can pass. The hook then refuses the push on it, which is exactly
// what row 4334 already accepted for a record with no head: the alternative is a comparison that
// skips, and a skip is the defect.
const UNRESOLVED_HEAD = "unresolved-head";

/**
 * Classify one arm.
 *
 * `status` is the gate's exit code, `record` the parsed evidence (or null), `base` and `head` the
 * diff this push is being checked against. Evidence for another base or head is another run's
 * answer and is not this arm's, so it is unclassified rather than read.
 */
const classifyArm = ({ gate, status, record, base, head }) => {
  const records = RECORDS[gate];
  if (!records) return { state: "unclassified", why: `${gate} is not an arm this module knows` };
  if (status === 1) return { state: "failed", why: "the gate reported an error" };
  if (status === 2) return { state: "did-not-run", why: "the gate could not run" };
  if (status === 3) {
    return gate === "apps"
      ? { state: "not-applicable", why: "a changed path no project owns" }
      : { state: "unclassified", why: "exit 3 is the app gate's not-applicable, and this arm does not give it" };
  }
  if (status !== 0) return { state: "unclassified", why: `exit ${status ?? "none"} is not one of 0, 1, 2 or 3` };
  if (!record) return { state: "unclassified", why: "no evidence was written, so nothing says what it measured" };
  if (base && record.base !== base) {
    return { state: "unclassified", why: `its evidence is for ${record.base ?? "no base"}, not ${base}` };
  }
  // The head is required of the record and of the caller, and neither side can be silent about it.
  // Row 4334 made it required of the record: the optional field was the one that says which commit
  // was measured, so a record that stopped carrying a head was classified against the base alone, and
  // a base cannot tell a run of this diff from a run of a neighbouring one. `typecheck-changed-apps.js`
  // can write `head: null` when its own `rev-parse HEAD` fails, which is how a headless record reaches
  // this reader at all.
  //
  // Row 4335 is the same hole on the caller's side: the comparison read `if (head && ...)`, so a
  // caller whose own head read failed skipped it and the arm was classified `checked` with neither
  // side naming a commit. Both callers now pass `UNRESOLVED_HEAD` instead of a falsy value, and this
  // guard refuses it before the comparison - so the head check cannot be skipped, only answered.
  if (!head || head === UNRESOLVED_HEAD) {
    return {
      state: "unclassified",
      why: "this run could not read its own head, so its evidence cannot be tied to a commit",
    };
  }
  if (record.head !== head) {
    return {
      state: "unclassified",
      why: record.head
        ? `its evidence is for head ${record.head}, not ${head}`
        : `its evidence carries no head, and this run is at ${head}`,
    };
  }
  if (records.checked(record)) {
    return { state: "checked", why: "the gate measured this branch's files and reported no error" };
  }
  if (records.nothingToCheck(record)) {
    return { state: "nothing-to-check", detail: skipDetail(gate, record), why: "the gate measured nothing" };
  }
  return { state: "unclassified", why: `its evidence carries ${describe(record)}, a result this module does not recognise` };
};

/** The phrase for one arm in the hook's closing line, and in a refusal. */
const summarise = (arm) => {
  switch (arm.state) {
    case "checked":
      return "checked, no error";
    case "nothing-to-check":
      return `nothing to check (${arm.detail ?? "the gate measured nothing"})`;
    case "not-applicable":
      return "not applicable (a changed path no project owns)";
    case "did-not-run":
      return "did not run";
    case "failed":
      return "failed";
    default:
      return `UNCLASSIFIED (${arm.why})`;
  }
};

module.exports = { classifyArm, readRecord, summarise, describe, skipDetail, RECORDS, UNRESOLVED_HEAD };
