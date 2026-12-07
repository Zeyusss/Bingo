import { isCashOnDelivery } from "./payment-method";

// One source for the words a buyer is told about a refund. Three places used to
// write their own: the cancellation, the job that settles it afterwards, and the
// case decision. They drifted - one said a person was already on a manual
// refund, one promised the buyer would be told when it was done, and the
// cancellation told the buyer the stock was back, which is the seller's line.
//
// The rules, written here so the next edit does not have to rediscover them:
// one waiting time and one hand-over deadline, both below and both interpolated
// rather than retyped; a pending refund never says the provider has it; a manual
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

// How long money takes to show up, in every refund message. The order page says
// the same, and a second wording is how "a few days" and "5 to 10 business days"
// ended up in the same product.
export const REFUND_WAITING_TIME = "5 to 10 business days";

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
export const MANUAL_REFUND_PROMISE_BUYER =
  "You will still be refunded; our team has been told and will review it.";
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
   * How the money would reach the buyer. A card refund lands on a statement; a
   * cash refund is handed over. Defaults to "card", which is every path where a
   * provider took the money.
   */
  method?: "card" | "cash";
  /**
   * What the buyer was actually paid, in minor units, for the paths where a
   * person records the payout: the amount on the ledger row, which can be less
   * than the order's total. A refund message without it leaves a buyer unable to
   * tell a partial settlement from a full one.
   */
  amountMinor?: number;
};

const openingClause = ({ orderId, by, lead }: BuyerRefundCopyOptions): string => {
  if (lead) return lead;
  if (!orderId) return "This order was cancelled";
  return by === "operator" ? `Our team cancelled order ${orderId}` : `Order ${orderId} was cancelled`;
};

// A hand payout is cash handed over: no payment method took this money, no
// statement will show it, and there is no provider timeline to wait out. It also
// keeps the agreed/whole distinction - an agreed amount may be less than the
// payment, so "the payment was refunded" is only true for the whole-order path -
// and it says the amount the payout recorded when the caller knows it.
const cashRefundSentence = (options: BuyerRefundCopyOptions): string => {
  if (options.scope === "agreed") {
    return "The refund was handed back to you in cash, so there is nothing to wait for on a statement.";
  }
  const paid =
    typeof options.amountMinor === "number" && options.amountMinor > 0
      ? `${(options.amountMinor / 100).toFixed(2)} EGP was`
      : "the money was";
  return `The payment was refunded: ${paid} handed back to you in cash, so there is nothing to wait for on a statement.`;
};

// A cash refund has no provider to accept it and no statement to appear on: it is
// owed until a person hands it over, which is the event the hand-payout notice
// tells the buyer about. So the cash arm promises the money the way the manual
// copy does and names no provider, no card and no statement.
const cashPendingSentence = (options: BuyerRefundCopyOptions): string =>
  options.followUp === "none"
    ? `${MANUAL_REFUND_PROMISE_BUYER} The refund is handed over in cash, so there is no payment method to watch and nothing to wait for on a statement.`
    : `We are arranging this refund and will tell you when it is handed over in cash; if it is not settled ${REFUND_HANDOVER_DEADLINE}, our team takes over.`;

// Typed as a total map over the states: a new state fails the build here rather
// than reaching a buyer with no words.
export const buyerRefundCopy: Record<
  BuyerRefundState,
  (options: BuyerRefundCopyOptions) => { title: string; message: string }
> = {
  refunded: (options) => ({
    title: "Your refund was issued",
    // Issued, not "on its way": the provider has a refund, which is not the same
    // claim as the money arriving.
    //
    // A hand payout is not a provider refund and must not borrow its sentence: no
    // payment method took this money, no statement will show it, and there is no
    // provider timeline to wait out. The amount is the one the payout recorded,
    // which can be less than the order's total.
    message:
      options.method === "cash"
        ? `${openingClause(options)}. ${cashRefundSentence(options)}`
        : options.scope === "agreed"
        ? `${openingClause(options)}. The refund has been issued to your payment method and can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`
        : `${openingClause(options)}. The payment was refunded: the money has been issued to your payment method and can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`,
  }),

  pending: (options) => ({
    // The title has to match the branch: where nothing watches the refund, no
    // confirmation is happening, so the message must not announce one.
    title:
      options.method === "cash"
        ? options.followUp === "none"
          ? "Your refund is still owed"
          : "We are still arranging your refund"
        : options.followUp === "none"
          ? "Your refund was accepted"
          : "We are still confirming your refund",
    // True whether the provider accepted the refund and has not settled it, or
    // nobody can say whether it moved - as long as something is actually
    // watching it. Where nothing is, the message says only what is known.
    message:
      options.method === "cash"
        ? `${openingClause(options)}. ${cashPendingSentence(options)}`
        : options.followUp === "none"
          ? `${openingClause(options)}. The refund has been accepted by the payment provider and can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`
          : `${openingClause(options)}. We are confirming the refund with the payment provider and will tell you as soon as it is confirmed; if it cannot be confirmed ${REFUND_HANDOVER_DEADLINE}, our team takes over.`,
  }),

  manual: (options) => ({
    title: "We still owe you this refund",
    // The money is still owed: the order records the amount and the refund queue
    // exists to pay it. Saying only what is happening reads as a refusal, which
    // is the one thing this message must not do.
    // Cash on delivery is handed over, not sent to a card: telling that buyer to
    // watch a statement for 5 to 10 business days describes a mechanism the money
    // is not going through.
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
