import { REFUND_STATES, ledgerNamesAPayer, refundLabelFor, type RefundState } from "@packages/utils/refund-copy";
import { formatEgp } from "@packages/utils/currency";

/**
 * The word for a settled case whose payer the read did not answer for.
 *
 * It names the case's own fact - the refund is settled - and no payer, because the ledger is the only
 * record of who sent the money and it did not answer. Neither of the other two words is true here:
 * "Refund paid by hand" claims a person paid, and "Refund issued" claims the read found no such row.
 * A row that says which of the three it is beats a row that picks one and hopes.
 */
export const REFUND_SETTLED_PAYER_UNKNOWN = "Refund settled";

/**
 * The word for a decision part of which has come back, with the rest still owed.
 *
 * The settle route takes an amount, so a payout can be smaller than the decision. Neither of the other
 * two words is true of that row: "Refund paid by hand" claims the whole decision went back, and
 * "Refund by hand" claims nothing has come back at all.
 *
 * It names no payer on purpose. The figure this row is priced from is everything that settled since the
 * decision - the order's marker less the base it stood at when the decision wrote its cap - and that
 * money can come from the provider, from a person, or from both on one row. A word that said "by hand"
 * would claim a person sent money a provider sent.
 */
export const REFUND_PARTLY_SETTLED = "Refund partly settled";

/**
 * The word for a case state in the panel's voice: the shared label for a state in the vocabulary, the
 * enum's own words for a value outside it, and a word that says the column could not be read for a
 * value that is there and unparseable.
 *
 * A value outside the union keeps the enum's words: the order's column can read
 * `partially_refunded`, which no case row carries and no label names, and inventing a word for it
 * would be the second vocabulary this module exists to remove. It is capitalised like the labels
 * beside it, because one cell carries one style.
 *
 * A whitespace-only column is not "no refund". It is a value nobody could parse, and calling it
 * absent makes a claim about the world out of a read that failed - the same mistake the wallet
 * answers with "Part of your balance could not be read" and the one `adminRefundStateWord` names in
 * this file when it says silence about a refund state is the defect.
 */
export const caseStateWords = (status?: string | null): string => {
  // One reading of the column, taken here because this is where a status becomes a word: the
  // membership test below is raw, and two of the three callers pass a row value rather than a
  // literal. A padded `refunded` was not in the list, so the cell printed the column's own
  // trailing-space echo instead of the label, and a value outside the vocabulary kept its padding
  // in the words it fell back to. Reading it once here makes every caller safe instead of making
  // each one remember.
  // An absent value and an unparseable one are different facts, and the code says which it is
  // looking at rather than collapsing both into one word. `null` is the ordinary state of an order
  // that has no refund - checkout writes `refundStatus: null` on every order it creates
  // (order-refund-record.ts:229) and the reopen path clears a case's status to null (cases.ts:2346)
  // - so a read that found nothing says so. A value that is there and whitespace-only is a read
  // that failed, and says that instead.
  const raw = status ?? "";
  const value = raw.trim();
  if (!value) return raw ? "Refund state unreadable" : "no refund";
  // The panel's audience is an admin reading a case about someone else's order, so the buyer's
  // second person is wrong here: `refundLabelFor("unverified")` answers "Checking your refund", and
  // the seller's payments table already ruled on this exact string for this exact reason
  // (packages/utils/refund-status.ts:326 uses "Refund not confirmed"). Same audience class, same
  // word.
  if (value === "unverified") return "Refund not confirmed";
  return (REFUND_STATES as readonly string[]).includes(value)
    ? refundLabelFor(value as RefundState)
    : value.replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());
};

/**
 * The panel's word for a case's refund, which is the card's rule without the row's suffix.
 *
 * The two readers are named here rather than each owning a copy, because a spec that renders the page
 * can only see that the two screens disagree - it cannot say which reader moved. Both are exported so
 * a test can ask each one what it says about one order and one state.
 */
export const casePanelRefundWord = (
  status: string | null | undefined,
  handPayoutRecorded?: boolean,
  partlySettled?: boolean,
): string => {
  // Part of the decision has come back and part is still owed, so the settled word would claim the
  // whole decision went back. The qualifier lives in the word rather than beside it, so the cell cannot
  // print "paid by hand" over an amount still owed.
  if (partlySettled === true) return REFUND_PARTLY_SETTLED;
  if (handPayoutRecorded === true) return caseStateWords("manual_settled");
  // The trim here decides one comparison and nothing else: the raw value is handed on, so
  // `caseStateWords` makes the one read of the column and the panel and the function cannot
  // disagree. Trimming to decide and then passing the trimmed value on is what made a
  // whitespace-only column answer "no refund" through this function while `caseStateWords("   ")`
  // answered "Refund state unreadable" - the same defect one call up.
  if ((status ?? "").trim() !== "manual_settled") return caseStateWords(status);
  return handPayoutRecorded === false ? caseStateWords("refunded") : REFUND_SETTLED_PAYER_UNKNOWN;
};

/**
 * The states `refundLabelFor` has a word for. This file used to keep its own copy of the
 * list "in the same order the copy module lists them", which is a second list that drifts
 * the first time a state is added on one side; it now reads the copy module's own runtime
 * twin, which carries a compile-time assertion that it holds every RefundState.
 *
 * A value outside this list is still a state the order carries, so `adminRefundStateWord`
 * prints it as it is rather than dropping it: silence about a refund state is the defect
 * this screen had, and a label invented for a value nobody wrote copy for would be a guess
 * about money. The card's case row is the one place that may not print an unknown value -
 * see `caseRefundWord` for why.
 */

/**
 * A state this screen may print a word for. `manual_refused` is not in REFUND_STATES because no row
 * holds it - `refundStatusOf` derives it from `manual` plus the provider's refusal stamp - but this
 * screen reads that reader's answer, so it has to accept it; without this the refused order fell
 * through to printing the raw value.
 */
const DERIVED_REFUND_STATES = ["manual_refused"] as const;

const isRefundState = (value: string): value is RefundState =>
  (REFUND_STATES as readonly string[]).includes(value) ||
  (DERIVED_REFUND_STATES as readonly string[]).includes(value);

/**
 * The word the admin order screen prints beside "Refund:", or null for an order that
 * carries no refund state.
 *
 * The order still reads Paid in the database after a refund - nothing moves it off Paid -
 * so the status line cannot tell a refunded order from a paid one. This is the state the
 * payload already carries, in the buyer's own words: `refundLabelFor` is what the buyer's
 * order list prints, and a second vocabulary for the same money is how two screens come
 * to describe one refund two ways.
 *
 * A lost chargeback is the bank's loss record (`chargebackLostAt`, which the admin detail
 * view carries), not a refund status: the close clears the status on the two paths that act
 * on one, so the row that lost the money usually arrives with no refund status at all, and a
 * row that reached the close with any other status keeps it beside the loss. A "disputed"
 * status beside a loss is legacy data from rows closed before the clear existed. The status
 * alone says nothing about whether the money is gone.
 */
export const adminRefundStateWord = (
  refundStatus: string | null | undefined,
  chargebackLostAt?: string | Date | null,
): string | null => {
  // The loss first, whatever the status says, because the status is not the record of it.
  // The lost-chargeback close writes `chargebackLostAt` and clears `refundStatus` on the two
  // paths that act on one (reconciliation.ts:845-854, :817-827) - so an ordinary lost
  // chargeback arrives here with no refund status at all, and reading the status first printed
  // nothing for exactly that row. A row that reached the close with any other status keeps it
  // beside the loss. A dispute still in flight has no loss recorded, so the two cannot be
  // confused in the other direction.
  //
  // "Chargeback lost" is the seller's own word for this row (their card's status text says
  // "chargeback lost"), not a second one: the two screens describe one bank decision.
  if (chargebackLostAt) return "Chargeback lost";
  const state = (refundStatus ?? "").trim();
  if (!state) return null;
  return isRefundState(state) ? refundLabelFor(state) : state;
};

/**
 * The word the admin order header prints for a refund recorded on the order's case, or
 * null when the case carries no refund state the product knows.
 *
 * The case read used to be filtered on "carries a refund status", which excluded nothing:
 * case-decision.ts:1645 initialises the case's refund status to the literal "none" and
 * :1975 writes it on every decision, so a case that refused the claim carries "none". That
 * value is not in REFUND_STATES, so `adminRefundStateWord(refundCaseStatus)` printed the raw
 * token and the card drew a refund row - "none (case on this order)" - for an order whose
 * claim was refused.
 *
 * This is the guard, not only the filter: a case state outside the vocabulary is a value
 * nobody has written copy for, and a row that says a refund happened on the strength of a
 * token this screen does not understand is a guess about money. An unknown string draws no
 * row and leaves the label alone, which is what makes a read that lets a new token through
 * harmless rather than a second defect.
 */
export const caseRefundWord = (
  refundStatus: string | null | undefined,
  handPayoutRecorded?: boolean,
): string | null => {
  const state = (refundStatus ?? "").trim();
  if (!isRefundState(state)) return null;
  // The payer first, because the ledger is the only record of it and the case state is not: a case
  // that reads `manual_settled` says the refund is settled, and two of the three writers that set it
  // pay nobody (row 2617).
  //
  // The word is the mechanism, not the completeness. This row is the card's summary and the case panel
  // below it is the detail: the settle route takes an amount, so a hand payout can be the whole
  // decision or part of it, and this card's payload carries the ledger's yes-or-no and none of the
  // figures that would tell the two apart. A summary that cannot tell them apart must not pick one -
  // "Refund paid by hand" over money still owed is what it used to print - so it says how the money
  // moves and claims nothing about how much of it has. "Refund by hand" is true of a waiting row, a
  // partial and a whole alike; the panel prices the row, so "partly settled" is said there and only there.
  if (ledgerNamesAPayer(handPayoutRecorded)) return `${refundLabelFor("manual_pending")} (case on this order)`;
  // Every other state's word is the same whether or not a person paid, so the ledger's silence about
  // them costs nothing and the row keeps the word it has always printed.
  if (state !== "manual_settled") return `${refundLabelFor(state)} (case on this order)`;
  // A settled case the ledger answered for: no settle-route debit means the money came back through
  // the payment method, which is the word the panel uses for the same fact.
  if (handPayoutRecorded === false) return `${refundLabelFor("refunded")} (case on this order)`;
  return `${REFUND_SETTLED_PAYER_UNKNOWN} (case on this order)`;
};

/**
 * The line for a refund the payment provider answered and this order refused to record.
 *
 * The event behind it (`refund_record_refused`) is written when the record write is refused - the
 * row moved under it, the row already records a settled refund, or the write threw - and no column
 * says so: the refund is real at the provider and the order still does not carry it. An admin
 * scanning a timeline must not read this as a refund that happened here, so the line says where the
 * money stands at the provider and, in the same breath, that this order did not record it.
 *
 * The three outcomes are kept apart rather than blurred into one sentence. "Refunded" is money the
 * provider sent, "pending" is money it accepted and has not paid out, and "manual" is nothing sent
 * at all - and an admin who acts on this has to know which of the three they are looking at. An
 * outcome this build does not know says so instead of borrowing one of them.
 *
 * The figure is the one the write refused to record. It is absent on the arm that refused a total
 * it could not price, so the line names the refund without a number rather than printing a figure
 * nobody computed.
 */
export const refundNotRecordedLine = (fact: {
  amountMinor: number | null;
  refundOutcome: string | null;
  reason: string;
  /**
   * The order's refund status at the moment the write was refused, carried on the event because it
   * is the fact the reason line needs: `settled_elsewhere` is returned for three different states,
   * and one sentence for all three told an admin that a hand payout and a dispute were both a
   * settled refund.
   */
  refusedStatus?: string | null;
  /**
   * The entries the refusal could not choose between, carried only by the reason that has them.
   * Optional because an event written before the field existed carries none, and the sentence has
   * to read without it rather than print an empty list.
   */
  candidates?: { amountMinor: number | null; landedMinor: number; paymentIntentId: string | null }[] | null;
}): string => {
  const money = fact.amountMinor === null ? "a refund" : `a refund of ${formatEgp(fact.amountMinor / 100)}`;
  const where =
    fact.refundOutcome === "refunded"
      ? `The payment provider sent ${money}`
      : fact.refundOutcome === "pending"
        ? `The payment provider accepted ${money} and has not paid it out`
        : fact.refundOutcome === "manual"
          ? `Nothing at the payment provider sent ${money}`
          : // No arms for "disputed" or "manual_pending" here. The writer types `outcome` as
            // "refunded" | "pending" | "manual" | null, so neither value can reach this line from
            // production; arms for them were copy the app could not print, driven only by a spec.
            // The state that refused the write travels on `refusedStatus`, which the reason below
            // reads.
            //
            // `"failed"` is a fourth value and it is deliberately absent. It exists on the event -
            // `refund_record_refused` with reason `settled_marker_unexplained` writes it - and it
            // never reaches this line, because that reason composes its own subject instead of
            // reading `where`: on a failed refund the figure the event carries is the excess the
            // order is wrong by, not the refund's amount, so "a refund of X" would be the wrong
            // sentence. An arm here would be a value no sentence reads - and because `where` is
            // computed eagerly it would not even be unreachable, just thrown away, which is worse.
            //
            // What would make it reachable again is a reason that reads `where` and is paired with
            // `"failed"`. None exists today and the writer's type cannot produce one, since it is
            // `"refunded" | "pending" | "manual" | null`. If one ever appears, the fallback below is
            // the honest answer for it - it says the provider's answer is not on the order rather
            // than inventing one - and the fix belongs in that reason's sentence.
            `The payment provider's answer for ${money} is not on this order`;
  // `settled_elsewhere` is the answer for three states, so the sentence names the one that refused:
  // "it is already marked refunded" is true of `refunded` whether or not a settled figure was
  // recorded beside it, and false of a hand payout queued and not sent, and false of a dispute the
  // bank is still deciding. This arm used to say "it already records a settled refund", which asserts
  // a figure - and on a row the provider refunded whose settled column was never filled it printed
  // one line above the card's own "Refunded: None recorded on the order", so the block contradicted
  // itself. The status is a mark; the money row beside this block is what says how much, if any, the
  // order carries, and this line must not answer that question for it. A fallback stays for a state
  // this build does not know, so a fourth cannot borrow one of these.
  const settledElsewhereWhy =
    fact.refusedStatus === "disputed"
      ? "a dispute on this order is already open, and the bank decides whether that money moves"
      : fact.refusedStatus === "manual_pending"
        ? "a hand payout for this order is already queued and has not been sent"
        : fact.refusedStatus === "refunded"
          ? "it is already marked refunded"
          : "it already records a refund this write would have overwritten";
  const why =
    fact.reason === "settled_elsewhere"
      ? settledElsewhereWhy
      : fact.reason === "row_moved"
        ? "the order changed while the record was being written"
        : fact.reason === "write_failed"
          ? "the write to the order failed"
          : "the order's log does not say why the write was refused";
  // One statement of the fact, then the reason, then what to do. The subject used to appear twice
  // in the clause and the reason restated it a third time, which reads as a screen arguing with
  // itself - and the label above already says this is a record from the provider's side.
  // One statement of the fact, then the reason, then what to do - and the last two follow the
  // REASON, not the function. Every `settled_elsewhere` arm refuses because something already owns
  // the record, so "this order never recorded it" and "write it down" are both false there: on
  // `refunded` the order does record it, on `manual_pending` the queued payout is where it will
  // land, and on `disputed` nothing can be written until the bank decides. `row_moved` and
  // `write_failed` are the opposite case - the order really has no record and the provider's answer
  // needs a home - so they keep the instruction word for word.
  if (fact.reason === "settled_elsewhere") {
    // The next clause refers back to the why clause and says what to do; it never restates it. Each
    // of these used to repeat its own reason - verbatim for the dispute, near-verbatim for the hand
    // payout, a paraphrase for the refund - and a sentence that says the same thing twice reads as
    // though the writer did not trust the first half. Read the whole line aloud with each state
    // substituted: repetition is audible and invisible in a diff.
    const next =
      fact.refusedStatus === "disputed"
        ? "Nothing to write until that decision lands."
        : fact.refusedStatus === "manual_pending"
          ? "Settle that payout rather than writing a second record."
          : "Nothing here to write.";
    return `${where}. This order is not the record: ${why}. ${next}`;
  }
  if (fact.reason === "settled_marker_unexplained") {
    // Row 4394. The provider's refund failed after this order counted it as settled, and no entry on
    // the order names that refund - so the settled figure is too high by this amount and nothing in
    // the code can take it off, because a release has to name the entry it releases.
    //
    // The sentence does not reuse `where`, and it makes no claim about the REFUND's size: the figure
    // on this event is the excess - the settled money no entry explains - and on a failed refund that
    // is not the refund's amount. Saying "a refund of 100.00" would be right about what to take off
    // and wrong about the refund, which is the defect this row exists to stop one layer up. So the
    // amount is named once, as the money counted that nothing explains, and the action takes that
    // amount off the figure.
    const counted =
      fact.amountMinor === null
        ? "counts money as settled that no entry on it names"
        : `counts ${formatEgp(fact.amountMinor / 100)} as settled that no entry on it names`;
    return `A refund failed at the payment provider, and this order ${counted}, so nothing here can take it off. Take that amount off this order's settled figure from the payment record.`;
  }
  if (fact.reason === "unidentified_movement") {
    // The provider sent the money back and this order counts movements of that amount with no refund
    // id on them, so nothing here can say which one the refund was - and the release that would take
    // it off the marker refuses rather than guess. The line names the amount and where the entries
    // landed and stops: the person reading it is deciding which entry to release, and the words say
    // what is known about the money rather than what is unknown about the bookkeeping.
    const landed = (fact.candidates ?? []).map((candidate) => formatEgp(candidate.landedMinor / 100));
    const counted =
      landed.length === 0
        ? "This order counts settled movements of that amount with no refund id on them"
        : `This order counts ${landed.length} settled movement${landed.length === 1 ? "" : "s"} of that amount with no refund id on ${
            landed.length === 1 ? "it" : "them"
          } (${landed.join(", ")})`;
    return `${where}. ${counted}, so nothing here can tell which entry this refund was. Release the refund from the entry it belongs to, using the payment record.`;
  }
  return `${where}. This order never recorded it: ${why}. Write it down from the payment record.`;
};
