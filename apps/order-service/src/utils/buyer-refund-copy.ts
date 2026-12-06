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
};

const openingClause = ({ orderId, by, lead }: BuyerRefundCopyOptions): string => {
  if (lead) return lead;
  if (!orderId) return "This order was cancelled";
  return by === "operator" ? `Our team cancelled order ${orderId}` : `Order ${orderId} was cancelled`;
};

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
    message: `${openingClause(options)}. Its payment was refunded: the money has been issued to your payment method and can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`,
  }),

  pending: (options) => ({
    title: "We are still confirming your refund",
    // True whether the provider accepted the refund and has not settled it, or
    // nobody can say whether it moved - as long as something is actually
    // watching it. Where nothing is, the message says only what is known.
    message:
      options.followUp === "none"
        ? `${openingClause(options)}. The refund has been accepted by the payment provider and can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`
        : `${openingClause(options)}. We are confirming the refund with the payment provider and will tell you as soon as it is confirmed; if it cannot be confirmed ${REFUND_HANDOVER_DEADLINE}, our team takes over.`,
  }),

  manual: (options) => ({
    title: "We could not refund this order automatically",
    // The money is still owed: the order records the amount and the refund queue
    // exists to pay it. Saying only what is happening reads as a refusal, which
    // is the one thing this message must not do.
    message: `${openingClause(options)}. You will still be refunded; our team has been told and will review it. Once it is sent, it can take ${REFUND_WAITING_TIME} to appear on your statement, depending on your bank.`,
  }),

  none: (options) => ({
    title: "Your order was cancelled",
    // Cash on delivery: nothing was taken, so there is nothing to send back and
    // nothing to collect at the door.
    message: `${openingClause(options)}. Nothing was paid online, so there is nothing to refund and nothing to pay on delivery.`,
  }),
};
