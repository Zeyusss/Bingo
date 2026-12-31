/**
 * What the buyer is told when a chargeback loss closes their refund (row: the close pays nobody).
 *
 * Zeyad's decision was that the remainder is between the buyer and their bank rather than ours to
 * send, and that decision only holds if the buyer is told. No figure and no date: we are not
 * promising anything and nothing is coming from us.
 */
export const chargebackLossClosedBuyerCopy = (owedMinor: number): { title: string; message: string } =>
  Math.max(0, Math.round(Number(owedMinor ?? 0))) > 0
    ? {
        title: "Your refund was closed",
        message:
          "The bank returned part of your payment for this order directly, and we have closed the refund here without sending one. The rest is between you and your bank: nothing further will be sent from here.",
      }
    : {
        title: "Your refund was closed",
        message:
          "The bank returned your payment for this order directly through a chargeback, so we have closed the refund here without sending one. Nothing further will be sent from here.",
      };
