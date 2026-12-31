// What a close on a recorded chargeback loss says, and the figures it says it with.
//
// Two surfaces read this: the note the close writes onto the order, and the queue's row before
// anybody presses. They must agree, and the only way to make them agree is to compute the figures
// once - the queue row's cap and the route's price are not the same quantity on every row shape, so
// a queue that derived `owed - loss` itself could print numbers that disagree with the note on the
// very row the person is looking at.
//
// The third figure is derived here rather than by a caller, for the same reason: the sentence names
// what the order promised, what the bank returned directly, and what is not being sent, and the last
// of those is the first less the second.
import { formatEgp } from "./currency";
import { refundPayoutPrice } from "./order-status";

export type ChargebackCloseFigures = {
  /** What the row promised to refund, from the same price the route pays from. */
  promisedMinor: number;
  /** What the buyer's bank returned directly on the lost chargeback. */
  lossMinor: number;
  /** What this close does not send: the first less the second, never below zero. */
  notSentMinor: number;
};

export const chargebackCloseFiguresOf = (order: {
  total?: number | null;
  refundedMinor?: number | null;
  refundOwedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundSettledBaseMinor?: number | null;
  chargebackLostMinor?: number | null;
}): ChargebackCloseFigures => {
  // Each field named rather than the row handed over whole: the unread-input gate refuses a
  // parameter passed straight into a call, because it cannot see which of its fields were read.
  const promisedMinor = Math.max(
    0,
    Math.round(
      Number(
        refundPayoutPrice({
          total: order.total,
          refundedMinor: order.refundedMinor,
          refundOwedMinor: order.refundOwedMinor,
          refundSettledMinor: order.refundSettledMinor,
          refundSettledBaseMinor: order.refundSettledBaseMinor,
        }).owedMinor ?? 0,
      ),
    ),
  );
  const lossMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
  return { promisedMinor, lossMinor, notSentMinor: Math.max(0, promisedMinor - lossMinor) };
};

/** The note a close writes onto the order. The order's voice, and the record of the figures. */
export const chargebackClosedOrderNote = (figures: ChargebackCloseFigures): string => {
  const closed =
    `Closed with nothing sent from here: the buyer's bank already returned ${formatEgp(figures.lossMinor / 100)} of this payment in a lost chargeback, so the refund this row carried is not owed. The loss is recorded on the order and no refund will be sent.`;
  if (figures.notSentMinor === 0) return closed;
  return `${closed} The order promised ${formatEgp(figures.promisedMinor / 100)}, the bank returned ${formatEgp(figures.lossMinor / 100)} of it, and ${formatEgp(figures.notSentMinor / 100)} is not being sent: that part is between the buyer and their bank.`;
};

/** The queue's row, in the queue's voice, before anybody presses. */
export const chargebackCloseQueueSentence = (figures: ChargebackCloseFigures): string => {
  if (figures.notSentMinor > 0) {
    return `The bank returned ${formatEgp(figures.lossMinor / 100)} of the ${formatEgp(figures.promisedMinor / 100)} this order promised in a chargeback, and the other ${formatEgp(figures.notSentMinor / 100)} will not be sent from here: it is between the buyer and their bank. Recording the loss closes the row and keeps the figure on the order.`;
  }
  return `The bank took ${formatEgp(figures.lossMinor / 100)} of this payment back in a chargeback, which covers what this order promised, so no refund is sent from here. Recording the loss closes it: the order keeps the loss named.`;
};
