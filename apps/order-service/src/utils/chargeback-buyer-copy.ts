/**
 * What the buyer is told when a chargeback loss closes their refund (row: the close pays nobody).
 *
 * Zeyad's decision was that the remainder is between the buyer and their bank rather than ours to
 * send, and that decision only holds if the buyer is told. No figure and no date: we are not
 * promising anything and nothing is coming from us. The order's short number is the one exception,
 * and it is not a promise: a number is an identifier, and a buyer with more than one order cannot
 * tell which of them a notice is about without it.
 *
 * The number is an argument rather than a read, the way the seller's case notice takes it. A row
 * written before the column existed carries none, and the sentence is then the one this function
 * has always written rather than one with a hole where the number should be.
 */
export const chargebackLossClosedBuyerCopy = (
  owedMinor: number,
  orderNumber?: string | null,
): { title: string; message: string } => {
  const named =
    typeof orderNumber === "string" && orderNumber.trim() !== ""
      ? `order ${orderNumber.trim()}`
      : "this order";
  return Math.max(0, Math.round(Number(owedMinor ?? 0))) > 0
    ? {
        title: "Your refund was closed",
        message: `The bank returned part of your payment for ${named} directly, and we have closed the refund here without sending one. The rest is between you and your bank: nothing further will be sent from here.`,
      }
    : {
        title: "Your refund was closed",
        message: `The bank returned your payment for ${named} directly through a chargeback, so we have closed the refund here without sending one. Nothing further will be sent from here.`,
      };
};
