// One answer to "can this order be closed as cash that never came", for both readers.
//
// Two things ask this question: the route that closes the order, and the seller's screen that
// offers the button. While the route was the only reader the rule lived inside the handler, and
// the moment a screen had to offer the action the two could disagree: a page that compares the
// label to one canonical string hides the button on a row the route still accepts ("COD",
// "Cash-on-Delivery"), and a page that knows only the shape offers a door that answers 409
// because the cash was already recorded. So the rule is here, the route's refusals are its
// sentences, and the screen is handed the same answer.
//
// The shape test and the refusals are separate answers on purpose. A row that is not this shape
// at all - a card order, a parcel that has not arrived, an order already closed - is not a door
// the page should mention: there is nothing for the seller to do and nothing to explain. A row
// that is the shape and is refused is one a seller can see and ask about, so the page prints the
// sentence that says why.
import { formatDay } from "@packages/utils/date";
import { isCashOnDelivery } from "@packages/utils/payment-method";

export type UncollectedCodCloseOrder = {
  status?: string | null;
  deliveryStatus?: string | null;
  paymentMethod?: string | null;
  refundStatus?: string | null;
  deliveryDisputedAt?: Date | string | null;
  fundsFrozenAt?: Date | string | null;
  openCaseId?: string | null;
  cashRemittedAt?: Date | string | null;
};

/** The refusal the route sends, with the code it sends it under. */
export type UncollectedCodCloseRefusal = { status: 400 | 409; message: string };

/** What the seller's screen draws: the button, the reason it is shut, or nothing at all. */
export type UncollectedCodCloseAnswer =
  | { kind: "available" }
  | { kind: "blocked"; message: string }
  | { kind: "not_this_shape" };

/**
 * The shape this door is for, and nothing about whether it may be walked through: a cash order
 * whose parcel arrived and which is still waiting on the cash.
 */
export const isUncollectedCodShape = (order: UncollectedCodCloseOrder): boolean =>
  isCashOnDelivery(order.paymentMethod) &&
  order.deliveryStatus === "Delivered" &&
  order.status === "Pending";

/**
 * Why this order cannot be closed here, or null when it can.
 *
 * The order of these checks is the answer to "which fact does the person need first": the shape
 * before the state, the buyer's own remedy before the money, and the recorded remittance last
 * because it is the one that says the cash did arrive.
 */
export const uncollectedCodCloseRefusal = (
  order: UncollectedCodCloseOrder
): UncollectedCodCloseRefusal | null => {
  if (!isCashOnDelivery(order.paymentMethod)) {
    return {
      status: 400,
      message:
        "Only a cash on delivery order can be closed for cash that was never collected. A paid order is cancelled or refunded, not closed here.",
    };
  }
  if (order.deliveryStatus !== "Delivered") {
    return {
      status: 400,
      message:
        "This order's parcel has not been delivered, so there is no cash to have been missed. Cancel the order instead.",
    };
  }
  // The answer to a second call as well as to a wrong one: an order that is not waiting on the
  // cash has already been closed, refunded or confirmed, and none of those is a thing this route
  // may overwrite.
  if (order.status !== "Pending") {
    return {
      status: 409,
      message:
        "This order is not waiting on a cash payment any more, so there is nothing to close here.",
    };
  }
  if (order.refundStatus) {
    return {
      status: 409,
      message: "This order already has a refund state on it, so it is not an uncollected cash order.",
    };
  }
  // The buyer's own remedy runs first. A dispute the buyer opened says the parcel is contested,
  // and closing the order would take the decision away from the path that owns it; a case
  // holding the money is the same rule from the other direction.
  if (order.deliveryDisputedAt) {
    return {
      status: 409,
      message:
        "The buyer has reported a problem with this delivery. That is the dispute path's decision, not this one.",
    };
  }
  if (order.fundsFrozenAt || order.openCaseId) {
    return {
      status: 409,
      message:
        "A case is holding this order's money, so it cannot be closed here. The case's decision owns the order.",
    };
  }
  // The cash may already be recorded. `recordCashRemittance` writes the stamp and leaves the
  // status alone, so a remitted order sits at Pending + Delivered for up to a week: this route's
  // shape exactly, and closing it would tell a buyer who handed cash over that nothing was
  // charged. The day is the marketplace's, through `formatDay`, because a money record dated by
  // UTC is a day early for anything stamped after local midnight.
  if (order.cashRemittedAt) {
    return {
      status: 409,
      message: `The courier's cash for this order was recorded on ${formatDay(order.cashRemittedAt)}, so it is waiting on the confirmation, not on the cash. It confirms itself when the window closes.`,
    };
  }
  return null;
};

/** The same rule, in the three answers a screen can draw. */
export const uncollectedCodCloseAnswer = (
  order: UncollectedCodCloseOrder
): UncollectedCodCloseAnswer => {
  if (!isUncollectedCodShape(order)) return { kind: "not_this_shape" };
  const refusal = uncollectedCodCloseRefusal(order);
  return refusal ? { kind: "blocked", message: refusal.message } : { kind: "available" };
};
