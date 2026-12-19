/**
 * The statuses a case row can be in, as the case model names them.
 *
 * open            the case exists and no admin has asked the seller for anything
 * awaiting_seller the admin asked, and the seller's 48 hours are running
 * decided         a decision is recorded; the money has been dealt with or is owed
 * closed          filed away, and the only way back is an admin reopen
 *
 * The list lives here rather than in the service because three places need it and two of
 * them cannot import from `apps`: the order service's case rules, the buyer's support
 * payload type, and the buyer's own page. It was three copies - the canonical list in
 * `case-rules.ts`, a second list inside the buyer payload's query, and the payload's type
 * - and a fourth status added to one of them left the others behind. `case-rules.ts`
 * re-exports these so every server import keeps its one address, the same way it
 * re-exports `NO_REFUND_REASONS`.
 */
export const CASE_STATUSES = ["open", "awaiting_seller", "decided", "closed"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

/**
 * The states a buyer may still add a note to a case in.
 *
 * `decided` is on the list on purpose: a decided case whose money has not settled is still
 * live, and "it arrived damaged after all" or "the amount was wrong" is information an
 * operator can still act on. `closed` is off it because a note there is a dead letter -
 * nobody reads that case again, nothing acts on it, and a box that accepted the words would
 * have told the buyer they had done something.
 *
 * The route refuses from this list and the page draws the field from it, so the box the
 * buyer sees and the refusal they would get cannot disagree.
 */
export const CASE_NOTE_ACCEPTING_STATUSES = ["open", "awaiting_seller", "decided"] as const;

/**
 * The states that refuse a note, and the only two that may.
 *
 * The complement of the accepting list is not a list: any status it left over refused a note and
 * was told the with-the-team sentence, which is how a closed case came to be told that somebody
 * was reading it. So the refusing side names its states the way the accepting side does, and a
 * status in neither list is an unrecognised one rather than a third kind of refusal.
 *
 * `awaiting_admin` is not a `CaseStatus`: two live rows carry the string and nothing in the tree
 * writes it, which is why this list is typed over strings rather than over the enum.
 */
export const CASE_NOTE_REFUSED_STATUSES = ["closed", "awaiting_admin"] as const;
export type CaseNoteRefusedStatus = (typeof CASE_NOTE_REFUSED_STATUSES)[number];

/**
 * Whether a stored status is one the refusing list names.
 *
 * A type predicate rather than an `includes` at each call site, so the only way into
 * `caseNoteRefusal` is through the check that narrowed the status to the list. That is what lets
 * the switch in it be exhaustive: the compiler decides that every refused status has a sentence,
 * and a status added to the list without one fails `tsc` instead of failing at runtime. A
 * `default: throw` would also have caught a misspelling, which is a different fault and not one
 * this code can answer for.
 */
export const isCaseNoteRefusedStatus = (status: string): status is CaseNoteRefusedStatus =>
  (CASE_NOTE_REFUSED_STATUSES as readonly string[]).includes(status);
