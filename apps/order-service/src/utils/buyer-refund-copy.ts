import {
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

// Which way the money has to travel decides the words: a card refund appears on a
// statement, a cash refund is handed over. A cash order told to watch a statement
// is told to look for money that will never arrive there. Every call site asks
// this rather than deciding it, because a site that leaves the answer out gets
// "card" and a cash order then reads as a card refund.
export const refundMethodFor = (order: { paymentMethod?: string | null }): "cash" | "card" =>
  isCashOnDelivery(order.paymentMethod) ? "cash" : "card";

// How long money takes to show up, in every refund message. The words live in
// packages/utils/refund-copy.ts, beside the buyer-facing sentences that also say
// them: this module cannot be imported by a package, so the constant travels the
// other way and is re-exported here for this service's callers. A second copy is
// how two different promises about one refund ended up in the same product.
export { REFUND_WAITING_TIME };

// When an unconfirmed refund stops being the buyer's wait and becomes a
// person's job. The reconciliation job hands over after 24 hours, so this reads
// "within a day" everywhere, never "a day or two".
export const REFUND_HANDOVER_DEADLINE = "within a day";

// The states a refund can be in. "skipped" is the job's own outcome for a row
// another runner already took, so it is not a state a buyer is ever told about.
export type SettleState = "refunded" | "pending" | "manual" | "skipped";
export type BuyerRefundState = Exclude<SettleState, "skipped"> | "none";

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
   * "order" when the whole payment went back, which is the cancellation and the
   * job. "agreed" when a case agreed an amount that may be less than the payment:
   * saying "its payment was refunded" there would tell a buyer of a 500 EGP order
   * that all of it came back when 200 did.
   */
  scope?: "order" | "agreed";
  /**
   * Which route the record points at, not which one the money took. "card" means a provider took the
   * money and its refund is what the buyer waits on. "cash" means a person paid it back - the value
   * comes from `handPaid ? "cash" : "card"`, so it is a proxy for "hand paid" and not a claim that
   * the money was handed over in cash. A hand payout is usually a transfer and can be a cash
   * handover, and the record does not say which, so no sentence here names a rail or a statement.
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

// A hand payout: no provider step is pending, because a person paying it is the event, and the
// state is only written once it happened. It also keeps the agreed/whole distinction - an agreed
// amount may be less than the payment, so "the payment was refunded" is only true for the
// whole-order path - and it says the amount the payout recorded when the caller knows it.
//
// It used to say "handed back to you in cash, so there is nothing to wait for on a statement", and
// both halves of that are claims the record cannot make: the payout is stored with a free-text
// reference and no field for cash, bank or wallet, so "in cash" is a guess, and a transfer does
// appear on the statement of the account it reached, so "nothing on a statement" is false for it.
// Who paid it back, and that it did not come through the payment method, is true either way.
const cashRefundSentence = (options: BuyerRefundCopyOptions): string => {
  if (options.scope === "agreed") {
    return "The refund was paid back to you by our team rather than through your payment method.";
  }
  const paid =
    typeof options.amountMinor === "number" && options.amountMinor > 0
      ? `${formatEgp(options.amountMinor / 100)} was`
      : "the money was";
  return `The payment was refunded: ${paid} paid back by our team rather than through your payment method.`;
};

// A hand refund has no provider to accept it: it is owed until a person pays it, which is the event
// the hand-payout notice tells the buyer about. So this arm promises the money the way the manual
// copy does and names no provider, no card, no cash and no statement - "handed over in cash" was a
// rail claim, and the promise to say when it is "handed over in cash" would have had to keep it.
const cashPendingSentence = (options: BuyerRefundCopyOptions): string =>
  options.followUp === "none"
    ? `${MANUAL_REFUND_PROMISE_BUYER} Our team pays it back by hand rather than through your payment method, so there is nothing to wait for as a refund.`
    : `We are arranging this refund and will tell you when our team has paid it back; if it is not settled ${REFUND_HANDOVER_DEADLINE}, it is escalated.`;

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
    title:
      options.method === "cash"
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
      options.method === "cash"
        ? `${openingClause(options)}. ${cashPendingSentence({ ...options, followUp })}`
        : followUp === "none"
          ? `${openingClause(options)}. The refund has been accepted by the payment provider and can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`
          : // The same rule as the page's pending line: the provider may never have had
            // this refund, and the day was a promise the escalation clock cannot keep,
            // because the sweep's own attempts are what move the age it measures.
            `${openingClause(options)}. We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.`,
    };
  },

  manual: (options) => ({
    title: "We still owe you this refund",
    // The money is still owed: the order records the amount and the refund queue
    // exists to pay it. Saying only what is happening reads as a refusal, which
    // is the one thing this message must not do.
    // Cash on delivery is handed over, not sent to a card: telling that buyer to
    // watch a statement for the card's waiting time describes a mechanism the
    // money is not going through.
    message:
      options.method === "cash"
        ? `${openingClause(options)}. ${MANUAL_REFUND_PROMISE_BUYER} We will arrange the refund with you.`
        : `${openingClause(options)}. ${MANUAL_REFUND_PROMISE_BUYER} Once it is sent, it can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`,
  }),

  none: (options) => ({
    title: "Your order was cancelled",
    // Cash on delivery: nothing was taken, so there is nothing to send back and
    // nothing to collect at the door.
    message: `${openingClause(options)}. Nothing was paid online, so there is nothing to refund and nothing to pay on delivery.`,
  }),
};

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
export const disputeRefundClause: Record<DisputeRefundState, (voice: RefundVoice) => string> = {
  cash: () => " and the cash refund is settled by hand",
  unrecorded: () =>
    " and the refund has not been recorded on the order yet, so a person has to check it and record it",
  refunded: (voice) => ` and the payment was refunded; it ${appearsOnStatement(voice)}`,
  accepted: (voice) =>
    ` and the refund was accepted and is still settling with the payment provider, so it has not appeared yet; it ${appearsOnStatement(voice)}`,
  // The buyer's promise is a sentence of its own and starts with a capital, so
  // the buyer's clause ends the failure sentence before it rather than splicing
  // it after a "so". The seller's is stored without one, to be spliced.
  owed: (voice) =>
    voice === "buyer"
      ? ` and the automatic refund did not go through. ${MANUAL_REFUND_PROMISE_BUYER} Once it is sent, it ${appearsOnStatement(voice)}`
      : ` and the automatic refund did not go through, so ${MANUAL_REFUND_PROMISE_SELLER_CLAUSE}. Once it is sent, it ${appearsOnStatement(voice)}`,
};
