// One sentence per refund state a buyer can be shown, in one place.
//
// The buyer's order page and the order list both read from here. The set is every
// state the server writes about a refund: an order carries "refunded", "pending",
// "manual", "manual_pending" and "disputed", and a case carries "failed" and
// "manual_settled" as well. The buyer module's header used to say the server
// records three states, which is how the other three ended up with no sentence at
// all: a failed refund, a hand payout and a chargeback in flight each read as a
// paid order with no refund line on it.
//
// The rules, the same ones the server's own vocabulary keeps:
// - a pending refund never says the provider has it;
// - a manual refund says the money is still owed, not only what is happening to it;
// - a chargeback is the bank's decision about the money, so its sentence never
//   promises a refund from us: the buyer's bank is taking the payment back, and a
//   line that says "you will still be refunded" over that is a promise nobody can
//   keep;
// - nothing promises a notification or a hand-over the calling path does not
//   actually perform.

/**
 * How long a card refund takes to show up, in every sentence that says it.
 *
 * It lives here rather than in the order service because this module cannot
 * import from apps: the order service imports this one, and its own messages
 * interpolate the same words. One string, one place, so the order page and the
 * order list cannot drift into two different promises about the same refund.
 */
export const REFUND_WAITING_TIME = "5 to 10 business days";

/**
 * Every refund state a buyer can be shown. "skipped" is not here: it is the job's
 * own outcome for a row another runner already took, never a state a buyer reads.
 */
export type RefundState =
  | "refunded"
  | "pending"
  // The provider could not be read. Not "failed" and not "pending": nothing is
  // known, so the sentence may not say the money is owed and may not say it is
  // coming. It says what we did not manage and what happens next, and the second
  // half is true because the refund sweep selects this state on every pass.
  | "unverified"
  | "manual"
  | "manual_pending"
  | "manual_settled"
  | "failed"
  // A refund that took part of the order's money, not all of it. The order page has had
  // this sentence for a while; the lists and the profile did not, so a partly refunded
  // order was labelled "Refunded" on both - a whole-order claim the money does not
  // support. The state is named here so every surface that prints a refund word can say
  // which of the two it is.
  | "partly_refunded"
  | "disputed";

/**
 * The short label for an order with some of its money back. One spelling, used by the
 * status label and by the list's own partial label, so the two cannot drift.
 */
export const PARTIAL_REFUND_LABEL = "Partially refunded";

/**
 * The sentence for a state, with the refund's route folded in where it changes the
 * words. A card refund lands in a bank account or a wallet and a hand refund is
 * handed over, so the card sentence over cash has the buyer watching a balance for
 * money already in hand. `method` defaults to "card", which is every path where a
 * provider took the money.
 */
export const refundLineFor = (state: RefundState, method?: "card" | "cash" | null): string => {
  if (state === "refunded") {
    if (method === "cash") {
      return "It was handed back to you in cash, so there is nothing to wait for on a statement.";
    }
    return `It has been issued to your payment method. It can take ${REFUND_WAITING_TIME} to appear in your bank or wallet, depending on your provider.`;
  }
  if (state === "pending") {
    // No time bound, and no channel. The escalation clock measures the order row's
    // age and the sweep's own attempts move that age, so "within a day" promised
    // something this code cannot keep; and the Paymob and cash rows reach this same
    // state, so naming the provider was false on them.
    //
    // "Watching" rather than "checking", because on the no-provider arms nothing asks
    // a provider again. What is true of every arm is that the refund sweep keeps the
    // row in its queue, and that a person takes it over at the first sweep strictly
    // after 24 hours from the row's last write: 24h to 24h30m where the cancel is that
    // write, 24h45m to 25h15m where one attempt is counted, 33h15m to 33h45m where the
    // retry ladder runs. Those are floors, not estimates - the sweep takes fifty rows
    // oldest first, so a backlog only ever pushes a row later. "Checking" was the same
    // over-claim in the first person that "confirming with the payment provider" was in
    // the third.
    return "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.";
  }
  if (state === "unverified") {
    // Two promises, both kept by the sweep: it asks the provider again every half
    // hour, and this page shows the answer once it has one. It does not promise a
    // message, because the page is the only channel that definitely carries it.
    return "We could not reach your payment provider to check this refund. We will try again, and this page will show the answer once we have it.";
  }
  if (state === "manual") {
    return "The automatic refund did not go through. It is still owed, and our team pays these back by hand.";
  }
  if (state === "manual_pending") {
    // The case recorded the amount as owed, and the refund queue exists to pay it
    // by hand. Say the money is still owed and how it travels; do not promise a
    // date, and do not send the buyer to a statement it will never appear on.
    return "The money is still owed to you. Our team pays these back by hand rather than through your payment method, so it will not appear on a statement.";
  }
  if (state === "manual_settled") {
    return "It has been paid back by our team rather than through your payment method, so there is nothing to wait for on a statement.";
  }
  if (state === "partly_refunded") {
    // The figure-bearing sentence is built by the status view, which has the settled
    // figure and the order's total. This is the sentence for a row that knows the money
    // partly came back and cannot say how much - it claims the part and no number, where
    // the whole-order sentence would claim the lot.
    return "Part of what you paid for this order has been refunded.";
  }
  if (state === "failed") {
    return "The automatic refund did not go through. Our team has it and will settle it with you directly; nothing has come back on your payment method yet.";
  }
  // "disputed": the buyer's bank is pulling the money back. Nothing here may say a
  // refund is coming - we are not the one deciding whether this money moves, and
  // paying a hand refund on top of a clawback is the defect this line must not
  // invite.
  // The second half used to lead. The buyer's question is whether money is
  // coming; that answer goes first and the reason follows it.
  return "There is no refund from us to wait for, because your bank has taken this payment back through a chargeback.";
};

// The sentences for a refund the sweep will not ask again.
//
// A row in "unverified" stops being asked when a dispute stamp, a case hold or a chargeback
// loss lands on it, and the retry sentence then promises something nobody keeps. The state
// cannot carry the fact - all three guards are columns the fold never sees - so the sentence
// has to, and the sentence is selected by the guard that stopped the row.
//
// The rule, and it is the reason there are two sentences here and not one: a sentence
// selected by a token that names the cause has to use the cause. One sentence serving two
// tokens either names one of them falsely or names none of them usefully, and a buyer's money
// page is the worst place to do either. A case hold is the buyer's own case and must not
// mention the provider at all; a dispute stamp is the row where nobody knows yet, so its
// sentence claims no cause. The third token, a lost chargeback, reads the disputed sentence
// the vocabulary already has: the provider answered, and that sentence says what happened.
export const UNVERIFIED_DISPUTE_STAMP =
  "We cannot finish this refund on our own yet. Our team has it now, and we will not pay it back by hand while they are still checking it.";

export const UNVERIFIED_CASE_HOLD =
  "Your case is open, so we are holding this refund until it closes.";

// The labels for the list, one per cause. "With our team" is accurate for the row nobody has
// answered on; it is not accurate for a row the buyer's own case is holding.
export const WITH_OUR_TEAM_LABEL = "With our team";
export const HELD_FOR_YOUR_CASE_LABEL = "Held for your case";

/** A short label, for the order list. */
export const refundLabelFor = (state: RefundState): string => {
  if (state === "refunded") return "Refund issued";
  if (state === "pending") return "Refund pending";
  if (state === "unverified") return "Checking your refund";
  if (state === "manual" || state === "manual_pending") return "Refund by hand";
  if (state === "manual_settled") return "Refund paid by hand";
  if (state === "partly_refunded") return PARTIAL_REFUND_LABEL;
  if (state === "failed") return "Refund failed";
  if (state === "disputed") return "Payment disputed";
  return "Refund needs review";
};

// The buyer's refund words that more than one app has to print.
//
// The rest of the buyer refund copy lives in apps/order-service/src/utils/buyer-refund-copy.ts,
// which is where a refund is decided. The buyer's app cannot import that file - it is another
// app's source, and its tsconfig does not list it - so the sentences a buyer reads on both
// screens live here and the order service re-exports them. One definition, so the two screens
// cannot describe the same money two ways.

// The promise a manual refund makes. The money is still owed - the order records the amount and
// the refund queue exists to pay it - so the sentence says that rather than only what is
// happening, which reads as a refusal.
export const MANUAL_REFUND_PROMISE_BUYER =
  "You will still be refunded; our team has been told and will review it.";

// A refund a person paid by hand is money the buyer already has. No sentence in the product said
// so: the card line talks about a statement and the manual line says the refund is still owed,
// which stops being true the moment it is handed over. A case row marks that with manual_settled.
export const MANUAL_REFUND_PAID_BUYER = "Our team has paid this refund to you.";

/**
 * The four refund words a case row carries, which are not the order's three.
 *
 * "manual_pending", "manual_settled" and "failed" are case-row states only: reconciliation-money.ts
 * says so, and an order's own refundStatus never holds them. Mapping them onto the order's
 * vocabulary is how a cash buyer ended up with no money line at all - "manual_pending" matched
 * nothing, so the page printed nothing, and a refund the team had already paid by hand read
 * exactly like one it had not touched.
 */
export type CaseRefundState = "manual_pending" | "manual_settled" | "refunded" | "failed";

// A total map over the case row's states: a fifth state fails the build rather than reaching a
// buyer with no words. Every line is the cash voice, because these states are only read for a cash
// order - a card order records its own refundStatus on the order and reads refundLine there.
export const caseCashRefundLine: Record<CaseRefundState, string> = {
  // Decided and not yet paid: the manual promise, in the hand-over voice the order service's
  // manual arm already uses.
  manual_pending: `${MANUAL_REFUND_PROMISE_BUYER} We will arrange the refund with you.`,
  // Paid by hand. Nothing here says "will": the money is already the buyer's.
  manual_settled: MANUAL_REFUND_PAID_BUYER,
  refunded: MANUAL_REFUND_PAID_BUYER,
  // The automatic refund did not go through, so the money is still owed. The card's could-not voice
  // describes a mechanism that never ran on a cash order.
  failed: `${MANUAL_REFUND_PROMISE_BUYER} We will arrange the refund with you.`,
};

// The line for a case row's own refund status, or null for a row that has none (or one this build
// does not know). Unknown values answer null rather than guessing a state, the same way
// refundStatusOf does for the order.
export const caseCashRefundLineFor = (state: string | null | undefined): string | null =>
  state === "manual_pending" || state === "manual_settled" || state === "refunded" || state === "failed"
    ? caseCashRefundLine[state]
    : null;

// A cash order's own refundStatus, which is not a case state and cannot go through the map above.
//
// The cancel path records "manual" on a cash order only when the cash was collected - an order
// nothing was paid on records nothing - and the dispute path records it only on a paid order. So
// "manual" on the row means money the seller holds and still owes, which is the same promise the
// manual_pending case state makes, and it maps onto that sentence rather than a second one written
// here. It matters because most cash orders never open a case: right after a cancellation or a
// resolved dispute there is no case row, and the page printed "Total Paid" and nothing else, which
// reads as the money being gone.
export const orderCashRefundLineFor = (state: string | null | undefined): string | null =>
  state === "manual" ? caseCashRefundLine.manual_pending : null;


/**
 * Why a no_refund decision was made.
 *
 * DECISION_OUTCOMES names what was decided and says nothing about why, so `reasonCode`
 * was a free string: the only values in the tree came from other things entirely. The
 * buyer's sentence appends the reason after a colon, and this is the whole set it may
 * name. It is here beside the sentences it qualifies, in the package the order service
 * and the buyer's page both read, so a screen cannot invent a fourth.
 *
 * The writer half - the decision screen that would make a person pick one - does not
 * exist yet, so a row that carries none of these reads the sentence with no clause at
 * all. That is deliberate: the reader lands ahead of the writer.
 */
export const NO_REFUND_REASONS = ["outside_policy", "claim_not_supported", "already_made_whole"] as const;
export type NoRefundReason = (typeof NO_REFUND_REASONS)[number];

/**
 * The clause a no_refund decision appends after its colon, or null when there is nothing
 * true to say.
 *
 * `already_made_whole` deliberately does not mention money: a case can be put right
 * without a payout - the item replaced, the fault fixed, the two sides agreed - and a
 * clause that claimed money moved would be the defect the refund copy exists to avoid.
 */
export const noRefundReasonClause = (reason?: string | null): string | null => {
  switch ((reason ?? "").trim()) {
    case "outside_policy":
      return "this order is not covered by the return policy it was sold under";
    case "claim_not_supported":
      return "what the case said could not be shown for this order";
    case "already_made_whole":
      return "this order has already been put right";
    default:
      return null;
  }
};

/**
 * The route out of a refusal: the words, and where the link goes.
 *
 * A no_refund decision is the one thing a buyer reads that leaves them with nothing
 * to do about it, so both screens that print it also offer the way to follow it up.
 * The sentence is kept in pieces because the middle of it is a link: the buyer's page
 * builds the anchor, and this module holds the words and the destination, so the two
 * screens cannot drift into two different offers of the same help.
 */
export const REFUSAL_FOLLOW_UP_LEAD = "If you have another problem with this order,";
export const REFUSAL_FOLLOW_UP_LINK = "contact us";
export const REFUSAL_FOLLOW_UP_HREF = "/contact";

/**
 * What a refusal leaves the buyer with, or null when there is nothing true to say.
 *
 * This was one string printed under every no_refund decision. "this order has already
 * been put right" is the one reason that says something happened to the order, so the
 * unchanged line under it contradicted the clause directly above it: the buyer read
 * that the order had been put right and that it stood as it was, in two consecutive
 * lines. A case that was put right says so in its own clause and is not also told that
 * nothing changed.
 */
export const noRefundOrderLine = (reason?: string | null): string | null => {
  if ((reason ?? "").trim() === "already_made_whole") return null;
  return "The order stands as it was.";
};

/**
 * The one sentence a buyer is shown when their case decided no refund, with the
 * reason's clause appended when the decision recorded one.
 *
 * The order page and the case page both read this, so the same decision cannot be
 * described two ways on two screens. With no reason, or one this build does not
 * know, it is the plain sentence and nothing else.
 */
export const noRefundSentence = (reason?: string | null): string => {
  const sentence = "Your case was reviewed and no refund is due on this order.";
  const clause = noRefundReasonClause(reason);
  // slice(0, -1) drops the sentence's closing period so the clause can follow a
  // colon, which means this depends on the plain sentence ending in one. Reword it
  // without a full stop and the clause lands on a sentence that never ends; the
  // byte-exact assertion in tests/unit/no-refund-sentence-voice.spec.ts goes red if
  // that happens, but read that before rewording rather than after.
  return clause ? `${sentence.slice(0, -1)}: ${clause}.` : sentence;
};

/**
 * The sentence for money that has come back on an order that still reads Paid.
 *
 * The seven refund states are whole-order words, and a partial refund leaves the
 * order with no refund status at all: part of the money went back and the rest of
 * the order stands. So this sentence carries the two figures and says nothing about
 * the order's fate - not cancelled, not returned - because a partial refund decides
 * neither, and a buyer who reads "cancelled" here stops waiting for the rest.
 *
 * "Has been refunded", not "returned to you": the figure behind it is the settled
 * amount, which says the provider completed the refund, not that the money is in the
 * buyer's account. A card refund takes days to appear, so a sentence that says the
 * money is back sends a buyer to check a balance that has not moved yet and then to
 * support. The line under this one says that without promising a date.
 *
 * Short on purpose. The line above it already says "Total Paid", so "you paid for
 * this order" repeats it, and the label already says "Refund:", so the sentence does
 * not open by saying it again; on a money line a buyer reads once, every word they
 * have to parse is a word that can mislead. Both arguments arrive formatted by the
 * screen's currency helper, so this module stays out of money formatting.
 */
export const partialRefundSentence = (
  settled: string,
  total: string,
  remaining: string,
): string =>
  `${settled} of the ${total} you paid has been refunded. The remaining ${remaining} is still applied to this order.`;

/**
 * The same pair on an order that is not going ahead.
 *
 * Two sentences rather than one with a clause appended at the call site: a reader can
 * see both, and neither can be produced by an edit that changed one half of it. The
 * second clause is the difference - money still doing its job on an order that stands,
 * against money the buyer is owed on one that does not.
 */
export const partialRefundClosedSentence = (
  settled: string,
  total: string,
  remaining: string,
): string =>
  `${settled} of the ${total} you paid has been refunded. The remaining ${remaining} has not been refunded.`;

/**
 * The line under a partial refund's sentence: when the money shows up.
 *
 * The settled figure says the provider completed the refund. It does not say the
 * buyer can see the money, and a card refund takes days to appear at the acquirers
 * this shop runs on. "Can take" keeps that a possibility rather than a promise, and
 * the window is REFUND_WAITING_TIME - the same one the whole-order sentence names -
 * so two lines about one refund cannot disagree about how long it takes. No figure:
 * a second amount here would compete with the two the sentence above carries.
 */
export const partialRefundNote = `It can take ${REFUND_WAITING_TIME} for the refunded amount to appear in your bank or wallet, depending on your provider.`;
