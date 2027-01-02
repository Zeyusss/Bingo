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
    const id = (comment && comment.id) ?? null;
    // A key every accepted comment has, so a caller can order a payload that carries no id. The
    // workflow's `gh pr view --json comments --jq` projection used to carry `{author,
    // authorAssociation, body}` and nothing else, and a rule that ordered by id silently kept every
    // line as current under it - #3302's own defect, one layer down, refusing #3304's re-signed pull
    // on the reviewer's superseded pid. The id is still the strong key; the position is the fallback.
    const createdAt = (comment && (comment.createdAt ?? comment.created_at)) ?? null;
    accepted.push({
      who,
      body: String((comment && comment.body) || ""),
      id,
      createdAt,
      key: id === null ? `index:${accepted.length}` : String(id),
    });
  }
  return { accepted, skipped };
};

/**
 * The accepted comments that open a verdict block, in order. A comment with no verdict line is prose
 * and is dropped here rather than at each caller, so a reader cannot check a comment's shas without
 * having answered the question this function answers.
 */
const reviewComments = (accepted) => accepted.filter((comment) => opensVerdictBlock(comment.body));

/**
 * The newest verdict comment from each author, by comment id.
 *
 * A cut that is re-parented for a fast-forward cannot be re-signed at the old head - the commit is
 * gone - so the reviewer re-derives the change and posts a corrected line, which is the move the
 * gate exists to allow. Reading the superseded line as a claim then refuses the pull on a head
 * nobody is signing any more: #3298 at 02e94a28, where the corrected line 8299851905 is pid-only
 * and the older 8299760891 still names 32c4d3e6, so the identity check refused a pull the gate
 * itself reads OK.
 *
 * Newest is by comment id and by nothing in the text. The id is the one order GitHub gives that a
 * reviewer cannot change by editing, and text order would let a quoted line - a line reading back a
 * superseded signature, which is how a reviewer explains the correction - look newer than the line
 * that superseded it.
 *
 * Where an author's comments carry no id, the order falls back to the position in the array, because
 * that is what such a payload carries: `gh pr view --json comments` returns comments oldest first,
 * and the REST endpoint the gate is tested against does the same. That fallback is not decoration -
 * the workflow's own jq projection dropped the id for as long as the rule existed, so the gate was
 * fed a payload with no order at all and kept the first line it met rather than the newest. #3304's
 * re-signed pull was refused on a superseded pid because of it. The projection now carries the id as
 * well, and the fallback covers every caller that still does not.
 *
 * The set is per author, so a stale line from one lane is still a finding when a different lane has
 * posted a newer one. It holds keys, not ids, so a caller can ask the same question of a payload that
 * has no ids; `acceptedComments` gives every comment a key.
 */
/**
 * The numeric value of a comment id, or null when it is not one.
 *
 * `gh pr view --json comments` gives `id` as a node id string - `IC_kwDOPGWCHM8AAAAB7sYbpQ` - while the
 * REST endpoint gives a number. `Number()` on a node id is NaN, and a max over NaN keeps the first
 * element, so a rule that assumed a number picked the OLDEST line of the three on #3304 and refused a
 * pull whose newest line was correct. That is why this returns null rather than a coercion: an id that
 * is not a number is not an order, and the caller falls through to the time.
 */
const numericId = (id) => {
  if (typeof id === "number") return Number.isFinite(id) ? id : null;
  if (typeof id === "string" && /^\d+$/.test(id)) return Number(id);
  return null;
};

const newestPerAuthor = (comments) => {
  const byAuthor = new Map();
  for (const comment of comments) {
    const list = byAuthor.get(comment.who) ?? [];
    list.push(comment);
    byAuthor.set(comment.who, list);
  }
  const newest = [];
  for (const list of byAuthor.values()) {
    const ids = list.map((comment) => numericId(comment.id));
    const times = list.map((comment) => (comment.createdAt ? Date.parse(comment.createdAt) : NaN));
    if (ids.every((id) => id !== null)) {
      // The strong order: GitHub's numeric id, which no edit changes.
      newest.push(list[ids.indexOf(Math.max(...ids))].key);
    } else if (times.every((at) => Number.isFinite(at))) {
      // The order the rule is actually about: when the comment arrived. `createdAt` is immutable -
      // an edit moves `updatedAt`, not this - so a reviewer cannot make an old line look newer by
      // editing it, and it does not depend on either API's id convention. A tie goes to the later
      // position, which is the order the payload carries them in.
      let best = 0;
      for (let i = 1; i < list.length; i += 1) if (times[i] >= times[best]) best = i;
      newest.push(list[best].key);
    } else {
      // Nothing to order by: the last comment the payload carries for this author is the newest one.
      newest.push(list[list.length - 1].key);
    }
  }
  return new Set(newest);
};

module.exports = {
  WRITE_SET,
  associationOf,
  newestPerAuthor,
  commentList,
  acceptedComments,
  reviewComments,
  reviewLines,
  opensVerdictBlock,
  reviewFields,
};
