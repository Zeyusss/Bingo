// Which pull-request comments count as a review line, for both gates that read them.
//
// `pr-verdict-gate.mjs` reads comments for signatures and refusals, and `check-body-shas.mjs` reads
// them for the head a reviewer signed - the one value a body may name without it being a claim about
// this head. Two readers of one input is how the two drift apart: the author filter, the list shape
// and the "a comment from anyone else is not a review line" rule are the same question in both, so
// they are answered here once.
//
// The trust rule is the write set: a line in a body can only come from someone who can edit the
// body, and anyone who can comment can comment, so the association is what makes reading a comment
// the same trust level as reading the body rather than a wider one.
//
// And what a comment's shas are worth. A comment is a claim only when it opens a verdict block, and
// the test for that is the gate's own: a review line under four columns of indentation, with the
// label's colon allowed to sit a space away. It was column-zero here while the gate accepted two
// leading spaces and `Reviewed-by :`, so a comment in either shape was a signature to the gate and
// invisible to this file - its shas unchecked, and the head it signed excusing nothing. Every other
// comment is prose - a refusal note that begins `**Refused at patch-id ...**` in bold opens no block,
// and a landing note that reads back twelve blob shas path by path is a person writing English.
// Reading those as claims was #3154's first version, and on master it refused #3151 for its own
// landing note: 19 problems across a body and nine comments, none of them about this head. Prose is
// not read, not excused and not counted.

const { isReviewLine, indentColumns } = require("./body-shas.js");

// The predicate is not defined here. `scripts/lib/body-shas.js` owns it - one definition, called by
// `reviewLines` below, by `verdictLines` there, and by the gate's own parser - because three rules in
// three places is how a line came to be a signature to one reader and invisible to another. Each of
// the last three refusals on this pull was a site that had not been converted; there is no fourth.

/**
 * The review lines in a body, in order, each with its indentation in columns.
 *
 * Fences are NOT skipped here, and that is a declared divergence rather than an oversight: the gate
 * treats a fenced line as a quotation, this reads it as a review line. The cost is stated in the
 * manifest's `covers` for check-body-shas.mjs - a comment quoting a verdict line as evidence gets its
 * shas checked, so a quoted stale sha would red the pull. A second rule to keep in step was the whole
 * defect this file exists to end, so the divergence is named where a reader will find it rather than
 * implemented twice.
 */
const reviewLines = (body) => {
  const out = [];
  for (const line of String(body ?? "").split("\n")) {
    if (isReviewLine(line)) out.push({ line, columns: indentColumns(line) });
  }
  return out;
};

/** Whether a body opens a verdict block at all. */
const opensVerdictBlock = (body) => reviewLines(body).length > 0;

/** The `head`, `tree` and `patch-id` a review line names - the values a signature excuses. */
const FIELD = /(?:^|[\s,(])(head|tree|patch-id)\s+`?([0-9a-f]{7,40})`?/gi;
const reviewFields = (body) => {
  const out = [];
  for (const { line } of reviewLines(body)) {
    const fields = {};
    FIELD.lastIndex = 0;
    let match;
    while ((match = FIELD.exec(line)) !== null) {
      const key = match[1].toLowerCase() === "patch-id" ? "patchId" : match[1].toLowerCase();
      if (!fields[key]) fields[key] = match[2];
    }
    if (fields.head || fields.tree || fields.patchId) out.push(fields);
  }
  return out;
};

/** The associations GitHub reports for people who could have edited the body. */
const WRITE_SET = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** `authorAssociation` from `gh pr view`, or `author_association` from the REST API. */
const associationOf = (comment) =>
  String((comment && (comment.authorAssociation ?? comment.author_association)) || "").toUpperCase();

/**
 * The list in a comments payload, or null when it is not one.
 *
 * `gh pr view --json comments` answers an array; the REST API answers an array; a wrapper may answer
 * an object with a `comments` array. Anything else is null, and each caller refuses it in its own
 * words rather than reading an unreadable payload as "no comments" - a gate that did that would
 * refuse a pull a reviewer had signed in a comment.
 */
const commentList = (raw) => (Array.isArray(raw) ? raw : Array.isArray(raw && raw.comments) ? raw.comments : null);

/**
 * The comments whose bodies are review lines, and how many were skipped for being outside the write
 * set. Returns null for a payload that is not a list, so the caller can refuse it by name.
 */
const acceptedComments = (raw) => {
  const list = commentList(raw);
  if (!list) return null;
  const accepted = [];
  let skipped = 0;
  for (const comment of list) {
    if (!WRITE_SET.has(associationOf(comment))) {
      skipped += 1;
      continue;
    }
    const who = (comment && comment.author && comment.author.login) || "a comment";
    accepted.push({ who, body: String((comment && comment.body) || ""), id: (comment && comment.id) ?? null });
  }
  return { accepted, skipped };
};

/**
 * The accepted comments that open a verdict block, in order. A comment with no verdict line is prose
 * and is dropped here rather than at each caller, so a reader cannot check a comment's shas without
 * having answered the question this function answers.
 */
const reviewComments = (accepted) => accepted.filter((comment) => opensVerdictBlock(comment.body));

module.exports = {
  WRITE_SET,
  associationOf,
  commentList,
  acceptedComments,
  reviewComments,
  reviewLines,
  opensVerdictBlock,
  reviewFields,
};
