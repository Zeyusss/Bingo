// What a closed case says to the buyer, in three arms rather than two.
//
// A decided case ends closed, so `status: "closed"` alone cannot say whether a decision happened.
// Until a second writer existed every closed row had been decided and the two were the same thing;
// a duplicate case closed by the collapse (scripts/lib/open-case-duplicate-close.js) has no outcome
// and nothing was decided, so it must not inherit the decision's sentence.
//
// The three arms, in this order:
//   1. an outcome exists - the decision's own sentence, unchanged;
//   2. no outcome and closeReason === "duplicate" - closed as a duplicate, nothing decided here;
//   3. anything else, including a null or absent reason - "This case is closed." and nothing about
//      a decision.
//
// The order matters and the third arm is why. A deployment can serve this code before the column
// exists, and an absent field reads as null; the neutral arm is the one that is true of every
// closed row, so an unreadable reason degrades to it rather than to the arm that asserts the row
// was a duplicate.
//
// The tail is one sentence in all three arms. "Only an admin can reopen it" is true and useless on
// its own: it names the person who can act and not the way to reach them, which is the next move
// the copy module supplies.
import { formatEgp } from "./currency";
import { noRefundSentence } from "./refund-copy";
import { CASE_CLOSED_NEXT_MOVE } from "./case-note";

/** The neutral arm: true of every closed row, whatever closed it. */
const CLOSED_WITHOUT_DECISION = "This case is closed.";

/**
 * A decided case's own sentence, and only a decided case's.
 *
 * The outcome is required. It used to be optional with a fall-through to "Your case has been
 * decided.", which was harmless while nothing but a decision wrote `closed` and became false the
 * moment a duplicate could be closed without one. A caller with no outcome has a closed case, not
 * a decided one, and answers it with `closedCaseSentence`; a caller that hands this a null outcome
 * is refused rather than told a sentence about a decision nobody made.
 */
export const decidedCaseSentence = (
  outcome: string,
  amountMinor?: number | null,
  reasonCode?: string | null,
): string => {
  // The parameter is non-nullable, so a null is a type error at the call site rather than a
  // sentence about a decision nobody made. If one arrives anyway - a payload cast, a legacy row
  // read through `any` - it degrades to the sentence that is true of every closed row instead of
  // throwing: this renders a buyer's money page, and a crash there is worse than a neutral line.
  if (!outcome) return CLOSED_WITHOUT_DECISION;
  switch (outcome) {
    case "full_refund":
      return "Your case has been decided. The decision is a full refund of this order.";
    case "partial_refund":
      // The amount is part of the decision, not of the refund: naming it claims only what was
      // awarded, and the refund line underneath says whether it has gone, is going, or needs the
      // team.
      return typeof amountMinor === "number"
        ? `Your case has been decided. The decision is a partial refund of ${formatEgp(amountMinor / 100)}.`
        : "Your case has been decided. The decision is a partial refund of this order.";
    case "no_refund":
      // The order page shows this same decision, so it reads the same sentence - and the same
      // reason clause - from the shared copy module. Two screens describing one decision in two
      // voices is how a buyer learns to distrust both.
      return noRefundSentence(reasonCode);
    case "replacement":
      return "Your case has been decided. The decision is a replacement for this order.";
    default:
      return "Your case has been decided.";
  }
};

/** The buyer's sentence for a closed case. See the arms at the top of this file. */
export const closedCaseSentence = (input: {
  outcome?: string | null;
  amountMinor?: number | null;
  reasonCode?: string | null;
  closeReason?: string | null;
}): string => {
  const tail = `Only an admin can reopen it. ${CASE_CLOSED_NEXT_MOVE}`;
  const { outcome, amountMinor, reasonCode, closeReason } = input;
  if (outcome) return `${decidedCaseSentence(outcome, amountMinor, reasonCode)} This case is closed. ${tail}`;
  if (closeReason === "duplicate") {
    // Nothing was decided here, and the case it was merged into is on the same order page.
    return `This case was closed as a duplicate of another case on this order. Nothing was decided here. ${tail}`;
  }
  return `${CLOSED_WITHOUT_DECISION} ${tail}`;
};
