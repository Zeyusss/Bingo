import {
  caseCashRefundLine,
  HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE,
  REFUND_PENDING_SENTENCE,
  REFUND_UNREADABLE_HAND_REFUND_SENTENCE,
  REFUND_WAITING_TIME,
  refundedCardSentence,
  refundedCardTitle,
  refundedCashTitle,
  refundedSettledSentence,
  refundedSettledTitle,
} from "@packages/utils/refund-copy";
import { orderReferenceOf } from "@packages/utils/order-number";
import { formatEgp } from "@packages/utils/currency";
import { isCashOnDelivery } from "./payment-method";
import { MANUAL_REFUND_PROMISE_BUYER } from "@packages/utils/refund-copy";

// One source for the words a buyer is told about a refund. Three places used to
// write their own: the cancellation, the job that settles it afterwards, and the
// case decision. They drifted - one said a person was already on a manual
// refund, one promised the buyer would be told when it was done, and the
// cancellation told the buyer the stock was back, which is the seller's line.
//
// The rules, written here so the next edit does not have to rediscover them:
// one waiting time and one hand-over deadline, the waiting time in
// packages/utils/refund-copy.ts and the deadline below, both interpolated rather
// than retyped; a pending refund never says the provider has it; a manual
// refund says the money is still owed rather than only what is happening to it;
// and nothing promises a notification or a hand-over the calling path does not
// actually perform.

// Which words apply, answered from how the buyer paid. `isCashOnDelivery` says whether a provider
// took the money: on a card order the provider's refund is the thing the buyer waits on, and on a
// cash order a person pays it back and the settle route stores a free-text reference with no field
// for bank, wallet or cash. So this picks the arm, and the arm it picks names no rail. Every call
// site asks this rather than deciding it, because a site that leaves the answer out gets "card" and
// a cash order then reads as a card refund.
export const refundMethodFor = (order: { paymentMethod?: string | null }): "cash" | "card" =>
  isCashOnDelivery(order.paymentMethod) ? "cash" : "card";

// How long money takes to show up, in every refund message. The words live in
// packages/utils/refund-copy.ts, beside the buyer-facing sentences that also say
// them: this module cannot be imported by a package, so the constant travels the
// other way and is re-exported here for this service's callers. A second copy is
// how two different promises about one refund ended up in the same product.
export { REFUND_WAITING_TIME };

// The states a refund can be in. "skipped" is the job's own outcome for a row
// another runner already took, so it is not a state a buyer is ever told about.
export type SettleState = "refunded" | "pending" | "manual" | "skipped";
export type BuyerRefundState =
  | Exclude<SettleState, "skipped">
  | "none"
  | "unverified"
  // A row the provider refused outright. Not a stored status - `manual_refused` is derived from the
  // status plus the stamp - but a buyer has to hear it as its own fact, because the generic hand-over
  // words read as a choice rather than as the fallback it is.
  | "manual_refused"
  // A row whose refund was never sent because the provider's own record could not be read. The
  // refusal arm's sentence says "the provider refused our request", and on this arm nothing was
  // asked: the request that failed was ours to read their record. A buyer waiting for money is
  // told the platform was refused when the platform never asked.
  | "manual_unchecked";

// The promise a manual refund makes, in each voice, in one place: the buyer's
// notification, the seller's line and the dispute notice, which goes to both,
// all read from here. The money is still owed - the order records the amount and
// the refund queue exists to pay it - so the message says that rather than only
// what is happening, which reads as a refusal.
// The buyer's promise is printed by the buyer's own screens as well, and that app cannot import
// this one, so the sentence lives in the shared package and is re-exported here for every caller
// in this service.
export { MANUAL_REFUND_PROMISE_BUYER };
// Stored without a leading capital, so a sentence that has to splice it mid-line
// does not get a capital letter in the middle and a proper noun is not mangled.
export const MANUAL_REFUND_PROMISE_SELLER_CLAUSE =
  "its refund is still owed; our team has been told and will settle it";
export const MANUAL_REFUND_PROMISE_SELLER =
  MANUAL_REFUND_PROMISE_SELLER_CLAUSE.charAt(0).toUpperCase() + MANUAL_REFUND_PROMISE_SELLER_CLAUSE.slice(1);

/**
 * What the calling path does after this message, which decides what the message
 * may promise. "reconciled" means a job keeps checking the refund and hands it
 * to a person after a day, so the message may say so. "none" means nothing
 * watches it: the message must not promise a confirmation or a hand-over.
 */
export type RefundFollowUp = "reconciled" | "none";

export type BuyerRefundCopyOptions = {
  /** The order the buyer will read about, used to build the opening clause. */
  orderId?: string;
  /**
   * The order's short number, when the caller has the row. The buyer reads it out to support
   * and it is what their order page shows, so a refund sentence naming the hex id is the one
   * screen that names the order differently. Optional because a caller may have only an id -
   * and because a row written before the column existed answers null - and `orderReferenceOf`
   * is what turns either of those into the six-character fragment the rest of the product uses.
   */
  orderNumber?: string | null;
  /** Who cancelled. An operator's cancellation must not read as the buyer's. */
  by?: "buyer" | "operator";
  /** Replaces the opening clause, for a path that did not cancel an order. */
  lead?: string;
  /** Defaults to "reconciled", the cancellation and the job. */
  followUp?: RefundFollowUp;
  /**
   * The provider could not be read at the door, so nothing here says it accepted or declined: the
   * refund stays pending, the sweep keeps asking, and a person takes it over only if it cannot be
   * confirmed. The one thing this arm must not print is a promise that a person already has the row
   * - the next sweep looks again first - and on a cash order it must not print the hand-payment
   * sentence either, which is the promise the `unverified` state exists to stop.
   *
   * So the flag routes EVERY method and every follow-up to the watching sentence: a card order with
   * no follow-up loses the acceptance claim and its window, and a cash order loses "our team pays
   * these back by hand". Both were false on a read nobody made. Defaults false, so every existing
   * caller keeps its current words and only the branch that knows opts in.
   */
  unreadable?: boolean;
  /**
   * "order" when the whole payment went back, which is the cancellation and the
   * job. "agreed" when a case agreed an amount that may be less than the payment:
   * saying "its payment was refunded" there would tell a buyer of a 500 EGP order
   * that all of it came back when 200 did.
   */
  scope?: "order" | "agreed";
  /**
   * Which route the record points at, not which one the money took.
   *
   * "card" means a provider took the money and its refund is what the buyer waits on. "cash" means a
   * person paid it back. The value is derived - `refundMethodFor` above answers it from how the buyer
   * paid (`isCashOnDelivery`), and `order-headline.ts` answers `handPaid ? "cash" : "card"` for the
   * payout - so "cash" is a proxy for "hand paid", not a claim that the money was handed over in
   * cash. The settle route stores a free-text reference and no field for bank, wallet or cash, so a
   * hand payout is usually a transfer and can be a cash handover, and nothing here says which.
   *
   * It used to read "a card refund lands on a statement; a cash refund is handed over", which is the
   * premise #1905 removed from the sentences below while leaving it in the type that carries the
   * proxy. No hand-payout sentence in this module names a rail or a statement: they say who paid the
   * money back and that it did not come through the payment method, which is true of every hand
   * payout. The card arms do name where the money lands, and must - "your bank or wallet" and "your
   * payment method" - because a provider refund is the thing a card buyer is waiting to see.
   * Defaults to "card", which is every path where a provider took the money.
   */
  method?: "card" | "cash";
  /**
   * What the buyer was actually paid, in minor units, for the paths where a
   * person records the payout: the amount on the ledger row, which can be less
   * than the order's total. A refund message without it leaves a buyer unable to
   * tell a partial settlement from a full one.
   */
  amountMinor?: number;
  /**
   * The write that records the refund on the order failed, so the order says
   * nothing about it. The buyer has one sentence and no way to check it, so the
   * message must not describe the money as done: a re-read returns the old status
   * and nothing is tracking what the buyer is waiting for.
   */
  unrecorded?: boolean;
  /**
   * The record holds a completion: the provider paid the refund out, or a person handed the cash
   * over. Absent means "not known", and the message then says the refund is being processed - the
   * conservative direction, because an understatement is a buyer waiting longer than they had to
   * and an overclaim is a buyer told their money is back when it is not. A call site that has
   * observed the settlement passes true; one that has not says nothing it cannot support.
   */
  moneyBack?: boolean;
};

const openingClause = ({ orderId, orderNumber, by, lead }: BuyerRefundCopyOptions): string => {
  if (lead) return lead;
  if (!orderId) return "This order was cancelled";
  // The product's own rule for naming an order, not a second copy of it: the number when the
  // row has one, the six-character fragment when it does not.
  const reference = orderReferenceOf({ id: orderId, orderNumber });
  return by === "operator" ? `Our team cancelled order ${reference}` : `Order ${reference} was cancelled`;
};

// A hand payout is a person paying the buyer back: no payment method took this money and no refund
// will appear on the card. The rail is not named, because the record does not hold one - the caller
// answers `method` from how the buyer paid (`refundMethodFor`), and the settle route stores a
// free-text reference and nothing else, so a cash-on-delivery buyer repaid by transfer is a case this
// arm describes wrongly the moment it says "in cash". It also keeps the agreed/whole distinction -
// an agreed amount may be less than the payment, so "the payment was refunded" is only true for the
// whole-order path - and it says the amount the payout recorded when the caller knows it.
const cashRefundSentence = (options: BuyerRefundCopyOptions): string => {
  if (options.scope === "agreed") {
    return "Our team has paid this refund back to you, rather than through your payment method.";
  }
  const paid =
    typeof options.amountMinor === "number" && options.amountMinor > 0
      ? `${formatEgp(options.amountMinor / 100)} was`
      : "the money was";
  // "order" is the refunds queue settling a row the order itself owes, and the settle route takes
  // an amount: a hand payout can be part of the order, so "The payment was refunded" is the
  // completeness claim #2171 removed from the order card, and the lead beside this sentence
  // already names what was paid. The figure and the hand-back stay, because they are true for any
  // amount and are what the buyer reads; only the clause that claims the whole payment came back
  // is dropped. The default arm keeps it for the callers that know the payment went back in full.
  if (options.scope === "order") {
    return `${paid} paid back to you by our team rather than through your payment method.`;
  }
  return `The payment was refunded: ${paid} paid back to you by our team rather than through your payment method.`;
};

// A hand payout has no provider to accept it and no refund to appear on the card: it is owed until a
// person pays it, which is the event the hand-payout notice tells the buyer about. So this arm
// promises the money the way the manual copy does and names no provider, no card and no rail - the
// record cannot say whether the hand-back was cash or a transfer, and "in cash" is false for the
// transfer.
//
// One sentence for both follow-up states. The branch that used to differ promised the buyer a
// message when the money moved and a person taking over if it had not settled inside a stated
// window, and nothing keeps either promise: the settle route writes no buyer notification, and the
// window constant was read by this sentence and nothing else, so no job measures it. A promise with
// no mechanism behind it is the defect this module exists to remove, so the words say only what is
// true on both paths - the money is owed and a person pays it. Telling the buyer when the money
// actually moves needs a sender, and it is its own row rather than a sentence.
const cashPendingSentence = (_options: BuyerRefundCopyOptions): string =>
  `${MANUAL_REFUND_PROMISE_BUYER} Our team pays these back by hand rather than through your payment method.`;

// Typed as a total map over the states: a new state fails the build here rather
// than reaching a buyer with no words.
export const buyerRefundCopy: Record<
  BuyerRefundState,
  (options: BuyerRefundCopyOptions) => { title: string; message: string }
> = {
  refunded: (options) =>
    options.unrecorded
      ? {
          title: "Your refund has not been recorded yet",
          message: `${openingClause(options)}. Your refund has not been recorded on the order yet, so our team has to check it and record it.`,
        }
      : {
          // The title comes from the module that owns the words, like the sentence under it. A
          // literal here would be the second copy this cut exists to remove. A hand payout is
          // not processing anything - the money was handed over - so the cash arm takes the
          // title that says so rather than a provider claim over a sentence about a statement
          // the buyer will never see it on.
          title:
            options.method === "cash"
              ? refundedCashTitle()
              : options.moneyBack === true
                ? refundedSettledTitle()
                : refundedCardTitle(),
          // Issued, not "on its way": the provider has a refund, which is not the
          // same claim as the money arriving.
          //
          // A hand payout is not a provider refund and must not borrow its
          // sentence: no payment method took this money, no statement will show
          // it, and there is no provider timeline to wait out. The amount is the
          // one the payout recorded, which can be less than the order's total.
          message:
            options.method === "cash"
              ? `${openingClause(options)}. ${cashRefundSentence(options)}`
              : // One sentence, from the module that owns the words, with the scope folded in
                // there: an agreed amount is not the whole payment, and a buyer told "the
                // payment was refunded" over a partial agreed refund was told the rest came back
                // too. The clause that carries the distinction now makes no completion claim
                // either, which the old one did twice over.
                `${openingClause(options)}. ${
                  options.moneyBack === true
                    ? refundedSettledSentence(options.scope === "agreed" ? "agreed" : null)
                    : refundedCardSentence(options.scope === "agreed" ? "agreed" : null)
                }`,
        },

  pending: (options) => {
    // A refund the order does not record is not being confirmed by anything: the
    // sweep selects orders on refundStatus "pending", and the write that failed is
    // the one that would have set it. So the honest wording is the one written for
    // a refund nothing is watching, whatever the caller said.
    const followUp = options.unrecorded ? "none" : options.followUp;
    return {
    // The title has to match the branch: where nothing watches the refund, no
    // confirmation is happening, so the message must not announce one.
    title: options.unreadable
      ? "We are still checking your refund"
      : options.method === "cash"
        ? followUp === "none"
          ? "Your refund is still owed"
          : "We are still arranging your refund"
        : followUp === "none"
          ? "Your refund was accepted"
          : "We are still confirming your refund",
    // True whether the provider accepted the refund and has not settled it, or
    // nobody can say whether it moved - as long as something is actually
    // watching it. Where nothing is, the message says only what is known.
    message:
      // One sentence for this arm on every path, and it is the watching sentence the pending state
      // already owns: a second constant saying the same thing is a second copy of one sentence, and
      // the next edit moves one of them. What the flag buys is the routing - card and cash alike
      // stop claiming something nobody read.
      options.unreadable
        ? `${openingClause(options)}. ${REFUND_PENDING_SENTENCE}`
        : options.method === "cash"
        ? `${openingClause(options)}. ${cashPendingSentence({ ...options, followUp })}`
        : followUp === "none"
          ? `${openingClause(options)}. The refund has been accepted by the payment provider and can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`
          : // The same rule as the page's pending line: the provider may never have had
            // this refund. The reason this used to give - that the day was a promise the
            // escalation clock could not keep, because the sweep's own attempts moved the age it
            // measures - has expired: the clock now reads the `refund_unverified` event's own
            // timestamp, which nothing rewrites. The sentence is kept for the reason that did not
            // expire: a watch exists and an escalation exists, and it names no window.
            `${openingClause(options)}. We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.`,
    };
  },

  // A decision whose provider could not be read: nothing was sent, nobody read the provider, and the
  // settle route refuses until somebody does. The words are the module's own unverified line rather
  // than a second sentence saying the same thing, and there is no promise in them - the buyer is
  // told the refund does not count until the provider confirms it, which is the fact.
  unverified: (options) => ({
    // Not the pending arm's "We are still checking your refund": nothing watches a case row in this
    // state. No sweep selects `order_cases` by `unverified`, and the refund queue's membership is a
    // query on orders, not on case rows - the way out is to reopen the case and decide it again once
    // the provider answers. A title that says somebody is checking would put a promise back with no
    // mechanism behind it, which is the defect this module exists to remove.
    title: "We could not confirm your refund",
    message: `${openingClause(options)}. ${caseCashRefundLine.unverified}`,
  }),

  manual: (options) => ({
    // The same flag as the pending arm. Promising the money back here would invite a second payment
    // on a refund the provider may already have sent; what makes the replacement sentence honest is
    // the settle route's own guard (`settleManualOrderRefund`), which refuses to pay until the
    // provider has been read and answered `none`. The note on the row is documentation; the route is
    // the guard.
    title: options.unreadable ? "We are still checking your refund" : "We still owe you this refund",
    // The money is still owed: the order records the amount and the refund queue
    // exists to pay it. Saying only what is happening reads as a refusal, which
    // is the one thing this message must not do.
    // Cash on delivery is handed over, not sent to a card: telling that buyer to
    // watch a statement for the card's waiting time describes a mechanism the
    // money is not going through.
    message: options.unreadable
      ? `${openingClause(options)}. ${REFUND_UNREADABLE_HAND_REFUND_SENTENCE}`
      : options.method === "cash"
        ? // The notice this sentence promises now exists, and it is built in two places: the case route
          // (settleManualRefund) sends the words `handPayoutRecordedCopy` below builds, and the
          // order-level settle route builds its own call at orders.ts:7185 with its own lead and
          // scope. Both tell the buyer, which is what this sentence promises; neither shares the
          // other's wording. It said nothing about being told while nothing sent anything (#1905).
          // The other half of the old promise - a person taking over if the money has not moved
          // inside a day - stays out: no job measures that window, and a sentence is not where a
          // clock comes from.
          `${openingClause(options)}. ${MANUAL_REFUND_PROMISE_BUYER} We will arrange the refund with you, and we will tell you when it has been paid.`
        : // No statement and no provider timeline: this state is the one where the automatic refund did
          // not go through and a person pays it, so "once it is sent" describes a route nothing takes.
          // The record cannot name the rail either - see cashRefundSentence above - so the sentence
          // says who pays and what will not appear on the card.
          `${openingClause(options)}. ${MANUAL_REFUND_PROMISE_BUYER} Our team pays these back by hand rather than through your payment method.`,
  }),

  manual_unchecked: (options) => ({
    // The same title as the refusal arm, because it is true of both facts: a person has to look at
    // this refund. The sentence is not the refusal's. Nothing was sent on this arm, so "the provider
    // refused our request" attributes a refusal to a request that was never made - what failed was
    // our read of the provider's own record, and asking again will not change it.
    title: "Your refund needs a person",
    message: `${openingClause(options)}. We could not read your payment provider's record of this refund, and asking again will not change that. We cannot yet say whether the money has already gone back; nothing automatic will send it, and a person will check before anything is paid.`,
  }),

  manual_refused: (options) => ({
    // The sentence the product already has for this state, from the module that owns the words - the
    // same one the buyer's screens show when they derive `manual_refused` from the stamp and the status.
    // A hand-over notification using the manual arm's promise would tell a buyer we will arrange the
    // refund with them, when the provider has already said it will not send it. The title is not the
    // manual one either: "We still owe you this refund" is the claim the message below disclaims,
    // because on a refused read nobody knows whether the money has already gone back. The title says
    // what is true of both facts - it is on hold - and matches the word the order list prints.
    title: "Your refund needs a person",
    message: `${openingClause(options)}. ${HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE}`,
  }),

  none: (options) => ({
    title: "Your order was cancelled",
    // Cash on delivery: nothing was taken, so there is nothing to send back and
    // nothing to collect at the door.
    message: `${openingClause(options)}. Nothing was paid online, so there is nothing to refund and nothing to pay on delivery.`,
  }),
};

/**
 * The words a buyer is sent when a person records the hand payout on their case.
 *
 * Built from the same pieces the order page prints at that state - the paid-back cash sentence and
 * the title that says the money was handed over - so the notice and the page cannot describe one
 * payout differently. The opening clause is the decision's own, because this money was agreed on a
 * case rather than on a cancellation, and it names the amount the payout recorded rather than the
 * decision's figure: on a decision the provider partly settled, the two are different numbers.
 */
export const handPayoutRecordedCopy = (options: {
  amountMinor: number;
  /**
   * Where the agreement behind the money was made.
   *
   * `agreed` is a decision on a case: a person agreed the figure and then paid it, so the lead
   * says the refund was agreed. `order` is the refunds queue settling a row the order itself
   * owes - a cancellation, or a row a case never touched - where nothing was agreed on a case and
   * a lead claiming one would describe a conversation that did not happen.
   *
   * Both leads name the amount that was PAID and neither claims the order was refunded: the
   * settle route takes an amount, so a hand payout can be part of a decision, and "Order X was
   * refunded" over a part payout is the completeness claim #2171 removed from the order card.
   */
  scope?: "agreed" | "order";
  /**
   * What the buyer's bank returned directly on a lost chargeback, when this payout is the remainder
   * of a payment the bank took part of.
   *
   * The sentence is ours, not a payment provider's: no provider rule reconciles the bank's part with
   * ours, and neither of the two large ones documents a queued commitment at all. So it states the
   * two figures and the wait, and the wait attaches to OUR refund - "that refund" rather than "it" -
   * because the bank's part is already in the buyer's hands and promising a timeline for it would be
   * a promise about somebody else's money.
   *
   * Null on every ordinary hand payout, which keeps the existing lead: a row the bank never touched
   * must not be told a bank returned part of it.
   */
  bankTookMinor?: number | null;
}): { title: string; message: string } =>
  (options.bankTookMinor ?? 0) > 0
    ? {
        // The title alone, from the module that owns the words - the same cash title the ordinary
        // hand payout carries. Calling the shared builder for it and discarding its message left
        // three arguments (followUp, scope, method) that this branch passed and never read, which
        // reads as though two sentences were in play when only one is.
        title: refundedCashTitle(),
        message: `The bank returned ${formatEgp(Number(options.bankTookMinor) / 100)} of this payment directly. We are sending you the remaining ${formatEgp(options.amountMinor / 100)}, and that refund can take ${REFUND_WAITING_TIME} to show in your bank or wallet, depending on your provider.`,
      }
    : buyerRefundCopy.refunded({
    // formatEgp already ends with the currency: the literal " EGP" that used to sit here printed
    // "100.00 EGP EGP" in the bell. The page builds from the same formatter without it, which is
    // how the two came to disagree about one payout while sharing every other piece.
    lead:
      options.scope === "order"
        ? `A refund of ${formatEgp(options.amountMinor / 100)} was paid to you for this order`
        : `A refund of ${formatEgp(options.amountMinor / 100)} was agreed for this order`,
    followUp: "none",
    scope: options.scope === "order" ? "order" : "agreed",
    method: "cash",
    moneyBack: true,
    amountMinor: options.amountMinor,
  });

/**
 * What a decision that cancels an order and tells BOTH sides about it says about
 * the money. The dispute decision is the one such path: its notice is read by the
 * buyer and the seller, so the clause is in the third person and never promises
 * the buyer anything the seller should not read ("you will still be refunded").
 * It is a clause, not a sentence: it is spliced after "The order is cancelled",
 * so it starts with a lower-case "and" and carries no full stop.
 *
 * The state is named by the caller, not decided here, because only the caller
 * knows what its refund call answered. Typed as a total map: a new state fails
 * the build rather than reaching a buyer with no words.
 *
 * - "cash": a cash order is handed back by a person, nothing to wait for.
 * - "unrecorded": the write that records the refund failed. Neither "refunded"
 *   nor "nothing was paid" is true of the record, and a re-read would return the
 *   OLD status while the money may well have moved. "A person has to record this"
 *   is the one sentence true both ways.
 * - "refunded": the provider has paid it out.
 * - "accepted": the provider took the refund and has not settled it. Not a
 *   failure: telling the seller it failed invites them to pay the buyer again.
 * - "owed": the automatic refund did not go through and a person settles it.
 *
 * Every card clause carries the same waiting time as the buyer's own refund
 * messages above, so one order does not give two timelines.
 */
export type DisputeRefundState = "cash" | "unrecorded" | "refunded" | "accepted" | "owed";

/**
 * Who the clause is written for. The dispute notice goes to both parties, so one
 * state needs two voices: the buyer reads about their own money, the seller about
 * the buyer's. The module already keeps a buyer and a seller variant of the
 * manual-refund promise for the same reason, so this is that pattern rather than
 * a new one.
 */
export type RefundVoice = "buyer" | "seller";

// The waiting time is the same fact in both voices, and it runs from now: the
// provider has the refund. Counting it from settlement ("once settled it can
// take...") is a second clock for one order, against this module's own rule that
// there is one waiting time.
const appearsOnStatement = (voice: RefundVoice): string =>
  voice === "buyer"
    ? `can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank`
    : `can take ${REFUND_WAITING_TIME} to appear on the buyer's statement, depending on their bank`;

// A total map over the states, as before: a new state fails the build here rather
// than reaching a buyer with no words. Each entry takes the voice it is written in.
export type DisputeRefundContext = { cashRecordedOn?: string | null };

export const disputeRefundClause: Record<DisputeRefundState, (voice: RefundVoice, context?: DisputeRefundContext) => string> = {
  // The dispute resolving is what makes a refund owed, not what pays it, and the record cannot say
  // the buyer paid: the only facts are the cash-on-delivery method, the shop's own mark that the
  // parcel was delivered, and the buyer's report of a problem. This arm said "is settled by hand",
  // which tells the buyer money has already moved, and then "the cash refund", which tells them the
  // cash changed hands - neither is established. So it names the mark it rests on, in the voice of
  // whoever is reading, and the reason the refund travels by hand.
  // The buyer gets one sentence whichever the record says: `cashRemittedAt` is staff-only, and a date
  // in a refund notice reads as progress on a refund that has not been sent, so the buyer's copy rests
  // on the shop's mark and makes no claim about the cash at all. The seller's arm carries the record,
  // because the seller's ledger is gated on that same column and the seller is the party who checks
  // with the courier. The instruction to send by hand is in both.
  cash: (voice, context) => {
    if (voice === "buyer") return " and the refund has to be sent by hand: the shop marked the parcel delivered";
    return context?.cashRecordedOn
      ? ` and the refund has to be sent by hand: you marked the parcel delivered, and the courier's cash for this order was recorded on ${context.cashRecordedOn}`
      : " and the refund has to be sent by hand: you marked the parcel delivered, and the cash is not recorded as collected";
  },
  unrecorded: () =>
    " and the refund has not been recorded on the order yet, so a person has to check it and record it",
  refunded: (voice) => ` and the payment was refunded; it ${appearsOnStatement(voice)}`,
  accepted: (voice) =>
    ` and the refund was accepted and is still settling with the payment provider, so it has not appeared yet; it ${appearsOnStatement(voice)}`,
  // The buyer's promise is a sentence of its own and starts with a capital, so
  // the buyer's clause ends the failure sentence before it rather than splicing
  // it after a "so". The seller's is stored without one, to be spliced.
  // The two voices are written out rather than one with a substitution: the buyer is told about
  // their own money and the seller about the buyer's. What neither may carry is the provider
  // schedule this clause used to end on - a waiting time measured from the provider sending a
  // refund, which is a schedule over a payout no provider makes, and the record holds no rail to
  // name in its place. The words are the owed sentence's own habitual form, spelled the same way
  // here and in the module's manual arms, so one fact is not said two ways.
  owed: (voice) =>
    voice === "buyer"
      ? ` and the automatic refund did not go through. ${MANUAL_REFUND_PROMISE_BUYER} Our team pays these back by hand rather than through your payment method.`
      : ` and the automatic refund did not go through, so ${MANUAL_REFUND_PROMISE_SELLER_CLAUSE}. Our team pays it back to the buyer by hand rather than through their payment method.`,
};
