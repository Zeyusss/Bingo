// The refusal a person has to settle, in the words an operator reads.
//
// When the last case on an order closes, the money the case was holding is
// released. Some of those releases are refused and a person owes the order an
// answer, so the refusal is written on the order: why, which case's close asked,
// and when. The schema's comment on those three columns used to say "Nothing reads
// it yet", and that was true of every screen - an admin looking at a held order saw
// the order and no reason on it, so the recorded fact helped nobody.
//
// The admin orders queue shows them now, and the sentence lives here rather than
// in that page: the queue is not the only reader that will want it, and two
// copies of the wording is how a screen and the record start disagreeing about
// one order.
//
// Display only. Nothing here reads the database or writes anything, and no
// screen that uses it may.

/** The reason a person is asked to settle: the seller's earning cannot be worked out. */
export const RELEASE_REFUSED_EARNING_UNKNOWN = "earning_unknown";

/**
 * The reason a person is asked to settle when the fee is recorded and the earning
 * still comes out below zero, because the fee on this order is larger than the
 * amount the order kept.
 *
 * A second token rather than one wider sentence, because the two are different
 * orders to go and fix. `earning_unknown` is an order with no fee on it at all.
 * This is an order whose fee is in the record and is bigger than what it kept: an
 * order a coupon took to zero still carries its full fee (order-money.ts:111-117),
 * so the earning is negative and there is nothing to pay out. One sentence covering
 * both told an operator to look for a missing fee on an order that has one.
 */
export const RELEASE_REFUSED_FEE_ABOVE_KEPT = "fee_above_kept_amount";

/**
 * What the screen says about a reason it has no sentence for.
 *
 * A reason written by a future release, or one this file has not been taught yet,
 * is still a refusal, so the line says what the screen knows and what follows from
 * it: no control on this screen releases the money. The token itself is not dropped
 * either - it goes on the origin line as a code, where whoever chases the refusal
 * can read it. A machine code as the sentence told an operator nothing they could
 * act on and hid the fact that the screen did not recognise it.
 */
export const RELEASE_REFUSAL_UNKNOWN_SENTENCE =
  "Refused for a reason this screen does not recognise yet, so no control on this screen releases the money.";

/**
 * One sentence per reason, saying what has to happen rather than naming the code
 * that wrote it.
 */
const RELEASE_REFUSAL_SENTENCES: Record<string, string> = {
  [RELEASE_REFUSED_EARNING_UNKNOWN]:
    "The seller's earning could not be worked out: no platform fee is recorded on this order, so the money stayed held.",
  [RELEASE_REFUSED_FEE_ABOVE_KEPT]:
    "The platform fee recorded on this order is larger than the amount the order kept, so the seller's earning came out below zero and the money stayed held.",
};

const tokenOf = (reason?: string | null): string => (reason ?? "").trim();

/** Whether this order's release was refused, so a person has to settle it. */
export const hasReleaseRefusal = (
  order?: { releaseRefusedReason?: string | null } | null,
): boolean => Boolean(tokenOf(order?.releaseRefusedReason));

/**
 * Whether the screen has a sentence for this reason. False is not an error: it is
 * a reason written after this screen, and the note says so in words.
 */
export const isKnownReleaseRefusalReason = (reason?: string | null): boolean =>
  Boolean(RELEASE_REFUSAL_SENTENCES[tokenOf(reason)]);

/**
 * Why the money was not released, as a sentence.
 *
 * A reason this file has no sentence for still produces one: the screen says it
 * does not recognise the reason and that no control on this screen releases the
 * money, rather than printing the code as if it were an explanation or leaving a
 * blank line.
 */
export const releaseRefusalSentence = (reason?: string | null): string => {
  const token = tokenOf(reason);
  if (!token) return "";
  return RELEASE_REFUSAL_SENTENCES[token] ?? RELEASE_REFUSAL_UNKNOWN_SENTENCE;
};

/** "case #3F9A21", the tail the order tables print. "" when the row does not say. */
export const releaseRefusalCase = (caseId?: string | null): string => {
  const id = (caseId ?? "").trim();
  return id ? `case #${id.slice(-6).toUpperCase()}` : "";
};

/** When the release was refused. "" when the row does not say, never a made-up date. */
export const releaseRefusalWhen = (at?: string | Date | null): string => {
  if (!at) return "";
  const when = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(when.getTime())) return "";
  return when.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

/** "#3F9A21": the order the line belongs to, in the tail the table prints. */
export const releaseRefusalOrderLabel = (orderId?: string | null): string => {
  const id = (orderId ?? "").trim();
  return id ? `#${id.slice(-6).toUpperCase()}` : "";
};

/**
 * The code, the case and the moment, on one line:
 * "code: fee_marker_missing - case #3F9A21 - 8 Dec 2026, 21:12".
 *
 * The code appears only for a reason the screen has no sentence for. A reason it
 * does explain needs no code: the sentence above is the whole of what it means,
 * and a token beside it invites a reader to decode something that is already said.
 */
export const releaseRefusalOrigin = (input: {
  releaseRefusedReason?: string | null;
  releaseRefusedCaseId?: string | null;
  releaseRefusedAt?: string | Date | null;
}): string => {
  const reason = tokenOf(input.releaseRefusedReason);
  return [
    reason && !isKnownReleaseRefusalReason(reason) ? `code: ${reason}` : "",
    releaseRefusalCase(input.releaseRefusedCaseId),
    releaseRefusalWhen(input.releaseRefusedAt),
  ]
    .filter(Boolean)
    .join(" - ");
};
