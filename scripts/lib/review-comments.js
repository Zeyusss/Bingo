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
    accepted.push({ who, body: String((comment && comment.body) || "") });
  }
  return { accepted, skipped };
};

module.exports = { WRITE_SET, associationOf, commentList, acceptedComments };
