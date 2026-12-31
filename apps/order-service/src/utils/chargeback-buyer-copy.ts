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

/**
 * What the buyer is told when a queued refund is brought down to what the bank returned.
 *
 * No figure, for the reason the close's copy gives: a figure in a notice is read as a promise
 * whatever the notice says it is, and this is the worst place to break that rule - the figure is
 * moving at the moment the sentence is written, so a second partial refund or a sweep that pays
 * something other than the reduced figure would leave a number in the buyer's message that nothing
 * honours. But a change with no way to see what it changed to is not acceptable either, so the
 * sentence says where the figure lives: the order's refund line, which is what the notice's link
 * opens.
 *
 * The number is an argument, as it is for the close's copy: a row written before the column existed
 * carries none, and the sentence is then the one without it rather than one with a hole in it.
 */
export const chargebackRefundReducedBuyerCopy = (
  orderNumber?: string | null,
): { title: string; message: string } => {
  const named =
    typeof orderNumber === "string" && orderNumber.trim() !== ""
      ? `order ${orderNumber.trim()}`
      : "this order";
  return {
    title: "Your refund has been reduced",
    message: `The bank returned part of your payment for ${named} directly, so the refund on this order has been brought down to what the bank returned. The order's refund line shows the amount now queued. The rest is between you and your bank.`,
  };
};
