import { formatEgp } from "./currency";
import { isRefundState } from "./refund-in-flight";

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
 * A refund sentence in two parts: the free text, and the clause that names the waiting window.
 *
 * The window is the only part of these sentences a person acts on - it is the answer to "when" -
 * and a list that has to bound a sentence cannot bound it by character count without cutting the
 * answer off. So the sentence is split at the clause that names the window, the free text is what a
 * bounded row holds, and the clause prints on its own line beside it.
 *
 * The parts are the sentence: `body` and `clause` concatenate to exactly the string the sentence
 * always was, separator and full stop included, so a buyer's screen joining them and a seller's
 * screen splitting them cannot end up with two versions of one promise. `clause` keeps its leading
 * comma or semicolon because that is what makes the join exact; a screen that prints it alone
 * trims that separator and nothing else.
 */
export type RefundSentenceParts = Readonly<{ body: string; clause: string }>;

/**
 * Where each whole-order sentence puts its window. The clause always begins at one of these
 * separators, and it is always the last one before the window.
 */
const WAITING_CLAUSE_STARTS = [", which can take", ", and it can take", "; it can take", ", it can take"] as const;

/**
 * The sentence in its two parts, or null when it names no window.
 *
 * Null rather than a whole-sentence body: a caller with nothing to bound should keep the sentence's
 * exact words and grow no second line, and a shape that says "no clause" is easier to hold than a
 * part that happens to be everything.
 */
export const splitRefundSentence = (sentence: string): RefundSentenceParts | null => {
  if (!sentence.includes(REFUND_WAITING_TIME)) return null;
  const at = sentence.lastIndexOf(REFUND_WAITING_TIME);
  const before = sentence.slice(0, at);
  const cut = Math.max(...WAITING_CLAUSE_STARTS.map((start) => before.lastIndexOf(start)));
  // A sentence that is nothing but the window - the partial refund's note - has no separator to cut
  // at: it is all clause, and a row prints it whole rather than bounding it.
  if (cut === -1) return { body: "", clause: sentence };
  return { body: sentence.slice(0, cut), clause: sentence.slice(cut) };
};

/** The sentence back, exactly: this is what a screen that has only the parts renders. */
export const joinRefundSentence = ({ body, clause }: RefundSentenceParts): string => `${body}${clause}`;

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
  // A provider answered that it will not send this refund, so a person owes the money instead.
  // Derived, never written: `refundStatusOf` answers this for a row that is `manual` and carries
  // `refundProviderRefusedAt`, through `providerRefusedRefund`, which is the only supported way to
  // ask. It is a state rather than a clause on `manual` because `manual` has three writers and two
  // of them never had a card in play - a sentence naming the refused attempt would be true of this
  // writer and false of a cash dispute, which is why the clause was removed from `manual` in row
  // 1376 and why that comment asked for its own state.
  | "manual_refused"
  | "manual_pending"
  | "manual_settled"
  | "failed"
  | "disputed";

/**
 * The same list as a value, for the readers that have to walk every state rather than
 * name one.
 *
 * The type above is compile-time only, so a test that wants to prove a rule holds for
 * every refund state has to write the states out again - and a hand-written list in a
 * spec is a list that misses the state added after it was written. This is the runtime
 * twin, and the assertion under it makes a state that exists in the type and not in the
 * array a compile error rather than a hole in whatever walks it.
 */
/**
 * The states a ROW can hold. `manual_refused` is deliberately absent: no writer stores it. It is
 * derived by `refundStatusOf` from `manual` plus the provider's refusal stamp, and it exists so the
 * buyer gets a sentence that says the attempt was refused rather than one that reads as a choice.
 *
 * The walkers that iterate this list render each state through every money screen and assert a
 * sentence, and that is a rule about rows - a row can hold `manual`, never `manual_refused`. Adding
 * a derived state here would make those walkers render a payload no server sends, and would demand
 * an arm from the admin panel, which reads a case row's own status and can never see this one. What
 * holds `manual_refused` instead is its own case, beside the readers that ask for it.
 */
export const REFUND_STATES = [
  "refunded",
  "pending",
  "unverified",
  "manual",
  "manual_pending",
  "manual_settled",
  "failed",
  "disputed",
] as const;

// Every RefundState is in the array. If a state is added to the union and not here, the
// Exclude below is no longer never and this line stops compiling - which is the only way a
// list like this stays complete. (An empty array typed by the Exclude would not do it: `[]` is
// a valid array of anything, so it compiles happily while the state is missing.)
// The derived state is excluded by name, which is the one way a state may be absent from the array:
// it is computed from `manual` plus the provider's refusal stamp and no writer stores it, so a
// walker that rendered it as a row would be rendering a payload no server sends. Any OTHER state
// added to the union and not to the array still makes this line stop compiling.
type RefundStatesAreComplete = Exclude<
  RefundState,
  (typeof REFUND_STATES)[number] | "manual_refused"
>;
export const refundStatesAreComplete: RefundStatesAreComplete extends never ? true : never = true;

/**
 * The sentence for a state, with the refund's route folded in where it changes the words.
 *
 * `method` is "card" where a provider took the money and sent it back, and "cash" where a payout was
 * recorded by hand. It is not a rail. `refundMethod` is derived (`handPaid ? "cash" : "card"`), the
 * settle route stores a free-text reference and has no field for bank, wallet or cash, and the
 * pay-by-hand job asks the operator for a transfer reference - so a hand payout is a transfer far
 * more often than it is cash in hand, and "handed back in cash" was never a claim the record holds.
 * The hand arms therefore name no rail: they say who pays and what will not appear on the card,
 * which is true of every hand-back. `method` defaults to "card", which is every path where a
 * provider took the money.
 */
/**
 * What a buyer is told once a card refund is on its way, as one string.
 *
 * The sentence it replaces said the refund "has been issued to your payment method", which is a
 * completed claim, and this page cannot see a completion: on a clean refund the money is in flight
 * at the provider, and on a refund that settles short the provider reports less than the order
 * committed and every case on it is held while a person checks the difference. The buyer was told
 * the money was on its way at the moment the system did not believe it.
 *
 * So the sentence says the shape rather than the end state: the refund is being processed, and the
 * amount shows once the provider completes it. That is true on a clean refund, true on one the
 * drift arm has flagged, and true on one that settles short - and it never asks the buyer to
 * understand a discrepancy, which is the reason there is no drift-specific wording here. Drift is
 * an admin fact; telling a buyer the system is unsure about their money is the one thing a page
 * still working the problem should never say.
 *
 * It is exported because a second buyer-facing module (the order service's own copy module) has to
 * say this same thing and used to write its own version of it. The sentence lives here, once, and
 * both read it.
 */
export const refundedCardSentence = (scope?: "agreed" | null): string =>
  scope === "agreed"
    ? `The amount you agreed is being refunded, and it will show in your bank or wallet once your provider completes it, which can take ${REFUND_WAITING_TIME}.`
    : `The refund is being processed, and the amount will show in your bank or wallet once your provider completes it, which can take ${REFUND_WAITING_TIME}.`;

/**
 * What a buyer is told once the record shows the refund completed, as one string.
 *
 * The sentence above is right for every arm that cannot see an end state, and wrong on the arms
 * that can: `refundSettledMinor` reaching the order's total, or the fold's money state being
 * "refunded" because the refund event said the whole order was refunded. On those rows the
 * record holds a completion, and "the refund is being processed" understates a fact the code
 * already has - the same kind of false as claiming one it cannot see, in the other direction.
 *
 * So the sentence follows the fact, and `refundLineFor`'s `moneyBack` is how a caller says it
 * holds one. No caller gets this by default: a path that has not checked gets the processing
 * sentence, so a forgotten call site understates rather than overclaims.
 *
 * The window stays in it. The record's completion is the provider's; the buyer's statement can
 * still lag by days, which is the only part of this a bank controls.
 */
export const refundedSettledSentence = (scope?: "agreed" | null): string =>
  scope === "agreed"
    ? `The refund of the amount you agreed is complete: it has gone back to your payment method, and it can take ${REFUND_WAITING_TIME} to show in your bank or wallet, depending on your provider.`
    : `The refund is complete: it has gone back to your payment method, and it can take ${REFUND_WAITING_TIME} to show in your bank or wallet, depending on your provider.`;

/**
 * The headline over that sentence.
 *
 * It said "Your refund was issued", which is the same completed claim one line higher, and a
 * screen that reads "Your refund was issued" over "The refund is being processed" says two
 * things a reader has to reconcile. The title is the line a buyer reads first, so it carries the
 * strongest claim the page can support, which is that the refund is being processed.
 *
 * The scope distinction the sentence keeps is not in the title: a title that named an agreed
 * amount would repeat the sentence under it, and the sentence is where the buyer needs it.
 */
export const refundedCardTitle = (): string => "Your refund is being processed";

/**
 * What a buyer is told when the record says a refund was paid out and does not record how much.
 *
 * The label above this line is "Refund issued", because that is what the column says: the provider
 * paid the refund out. The line cannot say the same thing in money terms, because this order holds
 * no figure for it - not the amount and not that all of it came back - so "the refund is complete"
 * would claim a completion nobody can size, and "the refund is being processed" would contradict
 * the column beside it. The label and the line answer different questions: the label is the
 * record's status word, the line is a claim about money.
 *
 * It used to say the refund "was issued" and then send the buyer to look in their bank - a completed
 * claim plus an errand, which is the shape #1745 removed everywhere else. That fix was scoped to the
 * sentences the copy module produces through `refundLineFor`, and this arm sits outside that
 * dispatcher, so it survived. The words now state the recorded fact and the limit of what this
 * screen knows: a refund is on the order, and nobody here can confirm it reached the buyer's method.
 */
export const refundedAmountUnrecordedSentence = (): string =>
  "A refund is recorded on this order, but we cannot confirm it has reached your payment method yet.";

/**
 * The headline over the completion sentence.
 *
 * Same rule as the sentence: the title carries the strongest claim the caller's record supports,
 * and on a settled refund that claim is that the money went back. It says "has gone back" rather
 * than "is complete" because the buyer's own bank is still the last step, and the sentence under
 * it gives the window.
 */
export const refundedSettledTitle = (): string => "Your refund has gone back";

/**
 * The headline over the cash refund, which is not processing anything: the money was handed
 * over. The card title said "Your refund was issued" for both methods, so a cash buyer read a
 * provider claim over a sentence saying there was nothing to wait for. It is a separate string
 * rather than a branch inside the card title, so the two claims stay visibly different.
 */
export const refundedCashTitle = (): string => "Your refund was handed back";

/**
 * What a buyer is told once a hand payout has happened.
 *
 * One string for the two arms that reach it - an order whose `refunded` state carries a hand payout
 * recorded against it, and a case row's `manual_settled` - because they are one fact, and two
 * versions of one promise about one payout is the defect this module exists to prevent.
 *
 * It names no rail and claims nothing about a statement, for the reason the owed sentence below
 * gives: the record cannot say whether the hand-back was cash or a transfer. "In cash" is false for
 * a transfer, and "nothing to wait for on a statement" is false for one too, because a transfer does
 * appear on the statement of the account it reached. #1904 cut that clause from the owed sentence;
 * the same clause was left behind on these two, where it is the same payout one step later.
 */
export const HAND_REFUND_SETTLED_SENTENCE =
  "It has been paid back by our team rather than through your payment method.";

/**
 * What a buyer is told while a hand payout has not happened yet: the money is still owed and a person
 * pays it. Two states share it because they are one fact at different points in the case - a refund a
 * person has to settle, and one a person has started - and the second half of the sentence is the same
 * in both: it did not come through the payment method.
 */
/**
 * The provider refused something about this refund, and a person is checking before anything is paid.
 *
 * One sentence for two facts, because the stamp behind this state cannot tell them apart: the
 * provider can refuse the refund itself, and it can refuse to answer whether a refund already
 * exists. On the first, nothing went back and nothing will from an automatic attempt. On the second,
 * nobody knows whether any of the money has already gone back, so a sentence promising the buyer the
 * money is still owed would be a promise the record cannot keep - and one saying a send was attempted
 * would describe an attempt that never happened.
 *
 * So it says the one thing true on both: our request was refused, nothing automatic will send it,
 * and nothing is paid until a person has checked. No date, and no claim about whether the money has
 * moved, for the same reason the hand-payout sentence gives none.
 *
 * "A person is checking" is not what it says, on purpose. The row sits in a queue and nothing
 * guarantees anyone opens it today, so a sentence in the present continuous promises work the
 * platform does not schedule. "Nothing will be paid until a person has checked" is true the moment
 * the row is written, and it is the half the buyer with money already back needs: nothing further
 * will be sent.
 */
export const HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE =
  "The provider refused our request, so nothing automatic will send it. We cannot yet confirm whether a refund has already gone back; nothing will be paid until a person has checked, and if the money has reached you we will not pay it twice.";

export const HAND_REFUND_OWED_SENTENCE =
  "The money is still owed to you. Our team pays these back by hand rather than through your payment method.";

/**
 * A refund the automatic attempt did not send and a person has to send by hand.
 *
 * The sentence used to end "Our team has it and will settle it with you directly", which is a promise
 * of contact in substance even though it names no call: nothing in the product contacts a buyer about
 * a hand refund, and the destination for the money is never collected from them, so there was nothing
 * behind the promise at either end. A promise nobody keeps is worse than a short sentence - the buyer
 * waits for a call instead of asking - so it says what is true and gives them the one route that
 * reaches a person.
 *
 * The route is real: `/contact` posts to `/api/contact` and reaches a human (the same fact
 * `checkout-unconfirmed-copy.ts` relies on when it names the page). It promises no reply time, no
 * call and no date, and names no rail - the rules this module's other sentences follow.
 */
export const HAND_REFUND_OWED_AFTER_REFUSAL_BY_PERSON_SENTENCE =
  "The automatic refund did not go through. Nothing has come back on your payment method yet, and a person on our team has to send this refund by hand. If you need to reach us about it, use the contact page.";

/**
 * Every sentence this module writes about money a person paid back.
 *
 * Exported as a set so a guard can ask membership rather than look for words. A list of forbidden
 * words is always one synonym behind - "your bank or wallet", "your provider", "business days", "five
 * working days" - and the sentence either is one of these or it is a different sentence that needs
 * writing down here, which is the moment someone decides whether it names a rail.
 */
export const HAND_PAYOUT_SENTENCES: readonly string[] = [
  HAND_REFUND_OWED_SENTENCE,
  HAND_REFUND_SETTLED_SENTENCE,
  HAND_REFUND_OWED_AFTER_REFUSAL_BY_PERSON_SENTENCE,
];

/**
 * The arms of `refundLineFor` that describe money a person pays back, declared here rather than read
 * out of the prose.
 *
 * `failed` is in the family and belongs there: "a person on our team has to send this refund by hand"
 * is a person settling the money outside the payment method. `refundLineFor("failed")` returns exactly that sentence -
 * `HAND_REFUND_OWED_AFTER_REFUSAL_BY_PERSON_SENTENCE` - and the buyer's page prints it as
 * `refundView.line` in the failed branch; the refused block prints `caseRefusedLine`, a different
 * sentence. It was the arm both reviewers' guards missed, because it says none of the words a hand
 * sentence was expected to say.
 *
 * No line numbers here, and the reason is worth keeping. This docblock used to cite a line in
 * `order-state.ts` as where the sentence renders live. That line is inside the doc comment for
 * `MONEY_STATES_THAT_SAY_THE_FAILURE`, an allow-list that is empty today and describes a different
 * rule, so a reader following the citation to check the claim found nothing rendering. A number in
 * one file pointing into another goes stale on the next edit and nothing notices; the symbols above
 * survive a rebase, an insertion and a reformat.
 *
 * The method arm is the fourth member and is named separately because `refunded` alone is the card
 * sentence: only `refunded` with a hand payout is a hand arm.
 */
export const HAND_PAYOUT_ARMS = {
  states: ["manual", "manual_pending", "manual_settled", "failed"],
  refundedWithMethod: "cash",
} as const;

/**
 * Whether a refund status is one of the arms where a person, not the payment method, pays the money
 * back.
 *
 * The question the buyer's page asks about a row, answered from the family above rather than from a
 * list kept beside the page. The page carried its own three states, one short of this list: `failed`
 * was missing, and it did not show because the page's other disjunct happens to match that arm's
 * sentence today. Coverage by luck is what this exists to end - a state added here reaches every
 * caller without an edit, and the page's own case iterates this list so a fifth state cannot join
 * without a sentence behind it.
 */
export const isHandPayoutStatus = (status: string | null | undefined): boolean =>
  isRefundState(status, HAND_PAYOUT_ARMS.states);

/** A refund still in the sweep's hands: the row is watched, and a person takes it over if it stalls. */
export const REFUND_PENDING_SENTENCE =
  "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.";

/**
 * The provider could not be read, and the refund is queued for a person to send.
 *
 * This is the arm where a hand refund is the plan, so the promise that the money will be paid back
 * is true - what is not true is that nothing has already gone out. The send failed and the re-check
 * could not answer, so the provider may already have the refund. The buyer is told that rather than
 * that they will be refunded.
 *
 * What earns the second clause is a route guard, not a note on the row: `settleManualOrderRefund`
 * reads the provider before it pays, answers 409 and writes nothing when the state is `inflight`,
 * and answers 409 when the state is anything other than `none` - which is where an unreadable read
 * lands. Only a provider answer of `none` reaches the hand payout, so nobody can send this money
 * without the provider having been read and having said no refund exists.
 */
export const REFUND_UNREADABLE_HAND_REFUND_SENTENCE =
  "We could not reach your payment provider to check this refund, so we cannot yet say whether it has already been sent. Our team will check with the provider before sending anything.";

/** The provider could not be reached to check it. */
export const REFUND_UNVERIFIED_SENTENCE =
  "We could not reach your payment provider to check this refund. We will try again, and this page will show the answer once we have it.";

/**
 * A dispute touched this payment, and nothing here may promise a refund.
 *
 * The token this arm answers means only that: `chargeback-order-writes.ts` writes "disputed" when
 * the dispute OPENS and again when it is LOST, so the payload behind this sentence proves a dispute
 * and nothing more. It used to say the bank "is taking this payment back", which is a claim about
 * what the bank is doing that the payload cannot support. The completed sentence is
 * CHARGEBACK_LOST_LINE, printed only where the loss itself is known.
 */
export const REFUND_DISPUTED_SENTENCE =
  "There is no refund from us to wait for while your bank is taking this payment back through a chargeback.";

/**
 * The buyer's version of the same line, and the only difference is the claim.
 *
 * The staff sentence says the bank "is taking this payment back", which the token cannot support: it
 * is written when a dispute opens and again when it is lost, so a row carrying it proves a dispute
 * touched the payment and nothing more. The buyer is the audience that acts on it, so the buyer gets
 * the sentence that claims only what is known. Staff screens keep their own wording.
 */
export const BUYER_DISPUTED_OPEN_SENTENCE =
  "There is no refund from us to wait for while a chargeback on this payment is still with your bank.";

export const refundLineFor = (
  state: RefundState,
  method?: "card" | "cash" | null,
  /**
   * Whether the caller's record holds a completion: a settled figure at the order's total, or a
   * refund event that said the whole order was refunded. Absent means "not known", which is the
   * conservative answer - the processing sentence claims nothing the page cannot see.
   */
  facts: { moneyBack?: boolean } = {},
): string => {
  if (state === "refunded") {
    if (method === "cash") {
      // A hand payout has no provider step to be pending: the handover is the event, and the
      // state is only written once it happened. The words are the settled hand sentence, because
      // what this arm is told is "a hand payout was recorded", not "the buyer was handed cash":
      // `refundMethod` is derived from the payout row, so a card order the team paid back by
      // transfer reaches this arm too, and "in cash" is then a rail the record never held.
      return HAND_REFUND_SETTLED_SENTENCE;
    }
    return facts.moneyBack === true ? refundedSettledSentence() : refundedCardSentence();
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
    return REFUND_PENDING_SENTENCE;
  }
  if (state === "unverified") {
    // Two promises, both kept by the sweep: it asks the provider again every half
    // hour, and this page shows the answer once it has one. It does not promise a
    // message, because the page is the only channel that definitely carries it.
    return REFUND_UNVERIFIED_SENTENCE;
  }
  if (state === "manual") {
    // `manual` means a person owes the money, and three writers reach it:
    // - a cash-on-delivery dispute (orders.ts:5296-5302), where there is no card payment to reverse;
    // - a row the sweep cannot watch (orders.ts:2729), whether or not an attempt failed;
    // - a provider refund that came back neither paid nor pending (orders.ts:5475), which writes the
    //   note "The payment provider did not send this refund." That is the one path here where an
    //   automatic attempt was in fact made and did not go through.
    //
    // One sentence has to be true for all three, so the failure clause was dropped deliberately rather
    // than narrowed: "the automatic refund did not go through" is false on the first two, and this arm
    // said it once before and it was removed (row 1376). What is true on all three is that the money
    // is still owed and a person pays it back. A sentence that named the failed attempt would be right
    // for the third writer and wrong for the other two; if that row deserves its own words, it needs
    // its own state, which is the state-vocabulary row and not this one.
    return HAND_REFUND_OWED_SENTENCE;
  }
  if (state === "manual_refused") {
    // The attempt happened and the provider said no. That is the fact `manual` cannot carry, and it
    // is the difference between a buyer reading "we will arrange the refund with you" as a choice
    // and reading it as the fallback it is. It still promises no date and names no rail, for the
    // reasons the two arms below give: the record cannot say whether the hand-back is cash or a
    // transfer.
    return HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE;
  }
  if (state === "manual_pending") {
    // The case recorded the amount as owed, and the refund queue exists to pay it
    // by hand. Say the money is still owed and how it travels; do not promise a
    // date, and do not send the buyer to a statement it will never appear on.
    //
    // One sentence for both methods, because the route is the same for both: the hand payout on this
    // path is a transfer a person makes, and no refund is raised at the provider. A method-specific
    // arm was tried here and deleted - it claimed the money goes back to the card and appears on a
    // statement, and nothing on this path credits a card. A sentence about a buyer's money that
    // describes a route the code cannot take is the defect this module exists to avoid, and one
    // argument away from rendering is not the same as unreachable.
    //
    // The sentence ends where the record ends. A rail clause was tried twice and cut twice: "on a
    // statement" is false for a transfer, which does appear on the statement of the account it
    // reached, and "no refund will appear on your card" is false for the cash-on-delivery buyers
    // this state is mostly reached by, who never had a card in play. The record cannot say whether
    // the hand-back was cash or a transfer - refundMethod is derived from handPaid, and the settle
    // route stores a free-text reference and nothing else - so there is no rail clause true of
    // every buyer here. Say the money is still owed and who pays it, and stop.
    return HAND_REFUND_OWED_SENTENCE;
  }
  if (state === "manual_settled") {
    // The same sentence as a `refunded` order whose payout was recorded by hand: one payout, one
    // promise, so the two arms cannot drift into two versions of it. The tail this used to carry -
    // "so there is nothing to wait for on a statement" - is the clause #1904 cut from the owed
    // sentence above, and it is false here for the same reason: the record cannot say whether the
    // hand-back was cash or a transfer, and a transfer does appear on the statement of the account
    // it reached.
    return HAND_REFUND_SETTLED_SENTENCE;
  }
  if (state === "failed") {
    return HAND_REFUND_OWED_AFTER_REFUSAL_BY_PERSON_SENTENCE;
  }
  // "disputed": the buyer's bank is pulling the money back. Nothing here may say a
  // refund is coming - we are not the one deciding whether this money moves, and
  // paying a hand refund on top of a clawback is the defect this line must not
  // invite.
  // The second half used to lead. The buyer's question is whether money is
  // coming; that answer goes first and the reason follows it.
  //
  // Present tense, because the token means a dispute in flight and nothing more:
  // `chargeback-order-writes.ts` writes "disputed" when the dispute OPENS and writes it
  // again when it is lost, so a row carrying it has not necessarily lost anything. The
  // completed sentence moved to CHARGEBACK_LOST_LINE, which is printed where the loss is
  // known to be a loss - by the sweep's own stop token or by the loss columns.
  return REFUND_DISPUTED_SENTENCE;
};

/**
 * The sentence for a chargeback the bank has already decided against the order.
 *
 * Separate from the "disputed" line on purpose. One string cannot serve both states: a
 * dispute in flight is "your bank is taking this back" and a lost one is "your bank has
 * taken this back", and printing the completed sentence on the open row tells a buyer their
 * money is gone while the bank is still deciding. This is printed only where the loss itself
 * is known - the sweep's stop token, or the loss columns on a payload that carries them.
 */
export const CHARGEBACK_LOST_LINE =
  "There is no refund from us to wait for, because your bank has taken this payment back through a chargeback.";

/**
 * The buyer's word for a chargeback the bank has already decided against the order.
 *
 * The buyer's order list and order page print this label, and both read the money outcome the
 * payload already carries. `refundLabelFor("disputed")` stays the word for every other audience and
 * for the open row: the seller and the admin read the loss from the columns they are given, and
 * their vocabulary is theirs.
 */
export const BUYER_CHARGEBACK_LOST_LABEL = "Payment reversed";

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

// The admin word and the buyer word are the same constant, and that is safe only because the two
// surfaces print different amounts of the row. The admin orders list prints `paymentCaveat` under
// the word (`apps/admin-ui/src/app/dashboard/orders/page.tsx:408` - the server's operator line, true
// of both refusals) and the buyer's list prints the word alone:
// `apps/user-ui/src/shared/components/tables/orders-table.tsx:85` says "The label alone is a
// complete statement", and that is the rule the buyer's side is built on. So a word added here has
// to be true with nothing under it, and has to sort the row correctly when a line does follow it.
//
// It also has to be chosen against the words already in this function, not on its own: an earlier
// candidate for the refused state was "Refund on hold", which is true of both facts and wrong
// beside "Refund pending" three lines up - a buyer with two orders would have had two words for
// waiting and no way to tell them apart - and "checking" was unavailable for the same reason
// against the `unverified` word. A new word is read next to the existing ones.

/** A short label, for the order list. */
export const refundLabelFor = (state: RefundState): string => {
  if (state === "refunded") return "Refund issued";
  if (state === "pending") return "Refund pending";
  if (state === "unverified") return "Checking your refund";
  if (state === "manual" || state === "manual_pending") return "Refund by hand";
  // Its own word. The row this came from was filed because the label was the whole story on the
  // screen a buyer scans: "Refund by hand" was true of a cash dispute, a queued hand payout and a
  // provider refusal alike, and the one state with something different to say - the attempt was
  // made and refused - kept the same phrase. A sentence the buyer has to open the order to read is a
  // sentence most buyers will not read.
  // "Refund blocked", not "Refund refused": nothing was refused about the refund. Our request to
  // read the provider was, and on the other fact behind this stamp nothing was sent at all.
  //
  // Not "on hold" either: `pending` above already says "Refund pending", and a buyer with two orders
  // would read two words that both mean waiting with no way to tell which one is moving - on a
  // refund that is the whole question. On the admin list "on hold" reads as someone is already
  // dealing with it, and the point of the refused bucket is that nobody is. "Blocked" is true of
  // both facts, threatens nothing the platform cannot do, and collides with no other word here.
  if (state === "manual_refused") return "Refund blocked";
  if (state === "manual_settled") return "Refund paid by hand";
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
 * What the buyer is told when a chargeback closed their refund and the dispute was won.
 *
 * The money is owed again and a person settles it from the refund queue, which is exactly the
 * state MANUAL_REFUND_PROMISE_BUYER already describes - so the promise is the sentence's second
 * half rather than a second promise, and the only thing added is what changed for the buyer: the
 * bank's reversal was undone because the dispute was decided for the shop. It says "our team"
 * rather than "the shop", because the queue that sends it is ours to work, and it promises no
 * notification and no hand-over this path does not perform. The figure goes through formatEgp, so
 * a 1,500.00 refund reads "1,500.00 EGP" here as it does on every other screen.
 */
export const reinstatedRefundSentence = (amountMinor: number): string =>
  `The bank's reversal on this order has been undone because the dispute was decided for the shop, so the ${formatEgp(Math.max(0, Math.round(amountMinor)) / 100)} refund is owed to you again. ${MANUAL_REFUND_PROMISE_BUYER}`;

/** The title of that notice. It says the refund is owed, not that it is on its way. */
export const REINSTATED_REFUND_TITLE = "The refund for this order is owed to you again";

/**
 * The five refund words a case row carries, which are not the order's three.
 *
 * "manual_pending", "manual_settled", "failed" and "unverified" are case-row states only:
 * reconciliation-money.ts says so, and an order's own refundStatus never holds them. Mapping them
 * onto the order's vocabulary is how a cash buyer ended up with no money line at all -
 * "manual_pending" matched nothing, so the page printed nothing, and a refund the team had already
 * paid by hand read exactly like one it had not touched.
 */
export type CaseRefundState = "manual_pending" | "manual_settled" | "refunded" | "failed" | "unverified";

/**
 * Whether a surface may name a person as the payer of this refund.
 *
 * Only the ledger answers it. The case's `manual_settled` does not: three writers set it and two of
 * them pay nobody (the lost-chargeback close and the provider-paid close), which is why a screen that
 * read the state alone told buyers "It has been paid back by our team" about money nobody on the team
 * had sent (row 2617).
 *
 * The flag is three-valued at the read - the settle route's debit exists, it does not, or the lookup
 * did not answer - and this treats the last two alike, because the buyer's copy has two sentences for
 * this state and one of them names a payer: an unanswered read takes the sentence that names nobody.
 * That is the conservative direction rather than a guess about who paid.
 *
 * Reach: two admin surfaces on one screen print a separate word for the unanswered read - the order
 * card's refund row and the case panel's state cell - and they print it from the same rule, because
 * when only the card had a third word the two surfaces named one payout two ways three inches apart.
 * No buyer reads a third sentence: both buyer screens call this before printing a hand-payout
 * sentence, so an absent flag there prints the sentence that names no payer, and the flag is absent
 * on exactly the payloads whose lookup failed.
 */
export const ledgerNamesAPayer = (handPayoutRecorded?: boolean): boolean => handPayoutRecorded === true;

// A total map over the case row's states: a sixth state fails the build rather than reaching a
// buyer with no words. Every line is the cash voice, because these states are only read for a cash
// order on the page - a card order records its own refundStatus on the order and reads refundLine
// there. The case door's buyer notice is the second reader, and it reads `unverified` here for a
// card order too: on that state nothing was sent and nobody read the provider, so the card voice
// has nothing truer to say.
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
  // The provider never answered, so nobody knows yet whether the money moved. The words are the
  // 502's own: nothing counts as refunded until the provider confirms it. No sentence here says it
  // failed or that it went through, and none says someone has been told: the provider-failure record
  // writes the case and its event and notifies nobody - the hand-refund arm is the one that calls
  // notifyAdminRefundNeedsManual, and its comment says the buyer's "the team has been told" is only
  // true because of that call. The promise every other owed-refund line carries would be false here.
  //
  // Reach: no page reads this line today, and it is written for the map's totality rather than
  // because a page shows it. This map is read only on a cash order (the buyer case page guards it
  // with isCashOnDelivery), and a cash order's provider answers "manual", so it lands on
  // manual_pending and can never reach unverified. The orders that can reach unverified are card
  // orders, and for those the PAGE reads the ORDER's refundStatus, which the failure path never
  // writes - so on the page a card buyer whose refund could not be confirmed sees no sentence about
  // the money at all. That is still true of the page, and wiring it there is a page change with its
  // own copy.
  //
  // It is no longer true of the tree: the case door's buyer notice reads this line through
  // `buyerRefundCopy.unverified`, because a case row in that state sends a notification whether or
  // not any page has a sentence for it.
  unverified:
    "We could not confirm the last refund attempt, and nothing counts as refunded until the provider confirms it.",
};

// The line for a case row's own refund status, or null for a row that has none (or one this build
// does not know). Unknown values answer null rather than guessing a state, the same way
// refundStatusOf does for the order.
export const caseCashRefundLineFor = (
  state: string | null | undefined,
  owedMinor?: number | null,
): string | null => {
  const base =
    state === "manual_pending" ||
    state === "manual_settled" ||
    state === "refunded" ||
    state === "failed" ||
    state === "unverified"
      ? caseCashRefundLine[state]
      : null;
  if (base === null) return null;
  // Row 974: the sentence followed the status and not the money. A `failed` row told the buyer "you
  // will still be refunded" while the order recorded nothing still owed, and on a row that did owe a
  // figure it named no amount - so the promise was made about a state rather than about money.
  //
  // The figure decides, where the page has one. No figure (an older payload) keeps the sentence it
  // has always printed, because a sentence naming an amount this page cannot read would be worse
  // than one that names none.
  const owed =
    typeof owedMinor === "number" && Number.isFinite(owedMinor) ? owedMinor : null;
  if (owed === null) return base;
  // Only the two states that promise money are rewritten. A settled refund is money the buyer
  // already has, and the figure does not change that sentence - "nothing is still owed" under a paid
  // line would read as a correction of it.
  if (state === "manual_pending" || state === "failed") {
    if (owed <= 0) return CASE_CASH_NOTHING_OWED;
    return `You will still be refunded ${formatEgp(owed / 100)}; our team has been told and will review it. We will arrange the refund with you.`;
  }
  return base;
};

// What a cash case says when the order records nothing still owed. It states the figure's fact and
// promises nothing: the state may still read `failed`, and "you will still be refunded" over a row
// that owes nothing is a promise to send money twice.
export const CASE_CASH_NOTHING_OWED =
  "Nothing is still owed on this refund, so there is no refund left to send.";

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
 * The sentence for a settled partial refund whose amount the record does not carry.
 *
 * `refund_settled` without `amountMinor` is every refund event the log already holds: the
 * field is newer than they are, and a settled partial refund therefore reached the money
 * line with nothing to print. `partialRefundSentence` then rendered the settled figure as
 * zero - "0.00 EGP of 80.00 EGP has been refunded" - which is a figure the provider never
 * reported, printed as though it had.
 *
 * The shapes that reach here are a `refund_settled` with `data: null`, one with
 * `{ full: false }` and no amount, and a recorded `amountMinor: 0`.
 *
 * So this sentence carries the one figure the record does carry, the total, and says that
 * part of it came back without claiming to know how much. It does not print the total
 * twice and it does not print a zero, and it carries no note: the arm that returns it
 * returns the sentence alone, because a waiting-time window on a row months old invites a
 * buyer to wait instead of asking. (The window's own words live once, in
 * `REFUND_WAITING_TIME`, and a spec counts them: a comment that retypes them is a second
 * source for the promise.)
 *
 * It carries no clause about the order's fate either, and that is a boundary rather than
 * an omission: the fold does not decide the fate in that arm - the page does, from the
 * row's own status - so a clause here would make the sentence depend on a decision this
 * function does not have, which is how a cancelled order ends up being told the rest is
 * still applied. The sentence states what the record carries; the page says what happened
 * to the rest.
 */
export const partialRefundWithoutAmount = (total: string): string =>
  `Part of the ${total} you paid has been refunded.`;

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
/**
 * The partial refund as a state, with no figure in it.
 *
 * A surface that prints the settled and total figures beside this sentence - the buyer's order
 * page prints both in its money block - does not need them said again in a sentence above: one
 * fact stated twice in two vocabularies is the defect this row was filed about (2271). A surface
 * with no figures beside it keeps `partialRefundSentence`, which carries them, because a
 * "refunded" with no amount reads as a refund of nothing.
 */
export const PART_REFUND_STATE_SENTENCE = "Part of this order has been refunded.";

/**
 * The hand-payout partial as a state, with no figure in it.
 *
 * A hand payout is not money that came back. The same row's money block labels its figure "Refund
 * owed", and the sentence under the status line says the rest of the total is still owed and that
 * our team pays these back by hand - so a state line claiming the refund arrived would contradict
 * the two lines below it. This is a second constant rather than one sentence bent to cover both
 * shapes, because the two shapes are different facts about the money.
 */
export const PART_REFUND_HAND_STATE_SENTENCE = "Part of this order is paid back by hand.";

/**
 * Where `partialRefundSentence` may be printed, and which of its three routes this cut covers.
 *
 * It names two figures, so it is only true while both are on the screen: the total it compares
 * against, and the settled figure it states. It reaches a screen by three routes, and only the
 * first two are held by the cut that added the state-only form:
 * 1. the headline's `sentence` (order-headline.ts) - held: every surface that prints it also
 *    prints the row's total, and the buyer's order detail takes `stateSentence` instead;
 * 2. the refund reader's `line` on a `partial` view, which the headline composes with the figures
 *    when `line` is null - held by the same call sites;
 * 3. the string the buyer's order page composes itself for its money block, page.tsx:828, from
 *    `refundView.line ?? partialRefundSentence(...)` - NOT held by this cut. That page prints the
 *    block's own figures beside it, so the sentence is not a second vocabulary there, but nothing
 *    in the type stops another surface copying that composition.
 * The settled figure lives in this sentence and nowhere else on the two list rows, so a card that
 * dropped it would show a "refunded" with no amount, which reads as a refund of nothing. A new
 * surface may take it only if it shows the total the sentence names; one that does not needs its
 * own form from the reader rather than this string.
 */
export const partialRefundSentence = (settled: string, total: string): string =>
  `${settled} of ${total} has been refunded.`;

/**
 * The sentence for a settled part whose remainder nobody could read.
 *
 * The settled figure is true and stays in front of it. What the row cannot say is whether
 * anything more came back, so it says that and only that: no active checking, no team taking
 * over, no amount still owed and no date. Each of those would be a claim the row does not
 * carry - the provider could not be read, which is a fact about the check rather than about
 * the money.
 */
export const PARTIAL_REFUND_UNCONFIRMED_LINE =
  "We haven't been able to confirm whether any more of this order has been refunded.";

/**
 * The waiting window, said about the money that has actually been refunded.
 *
 * The plain note has no subject: under a row whose remainder is unread, its "it" can only be
 * the whole order, so the window reads as a promise about money nobody confirmed. Naming the
 * amount keeps it about the refund that was issued.
 */
export const partialRefundIssuedNote = (settled: string): string =>
  `We've issued a partial refund, and it can take ${REFUND_WAITING_TIME} for the ${settled} to appear in your bank or wallet, depending on your provider.`;

/** Confirmed amount without a comparison or a statement window. */
export const refundedAmountSentence = (settled: string): string => `${settled} has been refunded.`;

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
export const partialRefundNote = `It can take ${REFUND_WAITING_TIME} to appear in your bank or wallet, depending on your provider.`;

/**
 * Whether a settled figure is the whole of an order's total.
 *
 * One rule, in the package, because two modules need it and a second copy is how the two drift:
 * the buyer's refund resolver decides a whole refund with it (`settledInFull`), and the order
 * page's money block decides whether the cost may still be called "Total Paid" with it. A
 * figure at the total is a whole; a missing figure or a missing total is not, because neither
 * can say what the whole is.
 */
export const settledReachesTotal = (
  settledMinor: number | null | undefined,
  totalMajor: number | string | null | undefined
): boolean => {
  const settled = Number(settledMinor ?? 0);
  if (!Number.isFinite(settled) || settled <= 0) return false;
  const total = Number(totalMajor ?? 0);
  if (!Number.isFinite(total) || total <= 0) return false;
  return settled >= Math.round(total * 100);
};

/**
 * The line for a hand payout queued on an order whose record says part of the money already
 * went back.
 *
 * The "manual" sentence is a whole-order sentence: "The automatic refund did not go through. It
 * is still owed, and our team pays these back by hand." Over a record whose log holds a settled
 * partial refund, both clauses are wrong for the part that did go back - and the row is
 * reachable, because a cancel on a partly refunded order used to write "manual" and a sweep
 * that gives up on a pending refund writes it over whatever the marker already says (row 1981:
 * a buyer told the automatic refund failed at the moment one settled).
 *
 * So the line states what came back and what is left, and keeps the hand-payout promise for the
 * rest. `settled` is the confirmed figure when the record carries one; null is the shape whose
 * `refund_settled` event predates `amountMinor`, where the amount is unknown rather than zero -
 * the same split `partialRefundSentence` and `partialRefundWithoutAmount` make on the money
 * line, so the two screens cannot describe one record differently.
 *
 * Both clauses name the quantity they are about: the figure that came back is named against the
 * order total, and the remainder is the rest OF THAT TOTAL rather than "the rest" of nothing in
 * particular. That is what stops the sentence disagreeing with the seller's payments table, where
 * the Owed back column speaks about the cap the queue recorded - a different quantity, and a row
 * with no cap says so there in its own words. Before this, the list printed arithmetic from the
 * total beside a column saying no cap was recorded, and a seller read two answers to one question.
 *
 * The voice is neutral - "the order total", not "the 80.00 EGP you paid" - because this one
 * sentence is printed on the buyer's order page and list AND on the seller's orders list, and
 * "you paid" is only true on one of them.
 */
export const handRefundOverPartialLine = (settled: string | null, total: string): string =>
  settled
    ? `${settled} of the ${total} order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.`
    : `Part of the ${total} order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.`;
