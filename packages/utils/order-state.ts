// What an order's events add up to, as one pure function.
//
// The order's own record is `order_events`, append-only, one row per fact
// (apps/order-service/src/utils/order-events.ts writes it). The columns a screen
// reads today - `orders.status`, `orders.deliveryStatus` - are the projection of
// those rows. This file is the projection's definition, and the only one: the
// writer asks it nothing (it writes what the caller's transition says), and the
// nightly replay check (scripts/order-events-replay.ts) asks it everything.
//
// Why that split is honest rather than circular: the writer records the FACT
// (this order was cancelled by the buyer, this parcel was handed to a carrier,
// this refund settled for 1,500 piastres). The fold below is the only place that
// says what a sequence of facts means for the columns. If a writer moves a column
// without a fact that justifies it, the replay check finds the row and names it -
// which is the whole reason the check exists, and why the projection cannot be
// allowed to describe itself in the event's payload.
//
// Cut 1 keeps the two legacy columns as the projection so no screen changes. The
// headline and the money state below are derived here and read by nothing yet;
// they are what cut 2 shows in the one status position he asked for.

/**
 * Every fact an order can record. A kind is a thing that happened, never a
 * status word: `cancelled` is a cancellation, not the string "Cancelled".
 */
export const ORDER_EVENT_KINDS = [
  // Before money
  "order_placed",
  "cod_placed",
  "payment_settled",
  "payment_abandoned",
  "payment_expired",
  // The order was closed because it could not be completed after the money was
  // taken; the refund is recorded by the refund events beside it.
  "completion_refused",
  // Closed without the delivery step moving: the webhook arms, the jobs, the
  // admin close and the refund drain all close an order this way today.
  "order_closed",
  // Cancelled by a person or by the platform, with the delivery step moving too.
  "cancelled",
  "cancellation_reverted",
  // The delivery step, one event per step
  "ordered",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "receipt_confirmed",
  // A problem, and what came of it
  "problem_reported",
  "dispute_resolved",
  "case_opened",
  "case_closed",
  "case_decided",
  // The money, after the sale
  "refund_committed",
  "refund_settled",
  "refund_failed",
  "chargeback_opened",
  "chargeback_won",
  "chargeback_lost",
] as const;

export type OrderEventKind = (typeof ORDER_EVENT_KINDS)[number];

export type OrderEventActor = "buyer" | "seller" | "admin" | "system" | "provider";

/**
 * One stored row, in the shape the derivation needs. The service hands over the
 * Prisma row; the replay script hands over a projected one. Nothing else.
 */
export type StoredOrderEvent = {
  seq: number;
  kind: string;
  actorType?: string | null;
  at?: Date | string | null;
  data?: Record<string, any> | null;
};

/** The money question, answered apart from the delivery question. */
export type OrderMoneyState =
  | "unpaid"
  | "paid"
  | "refund_pending"
  | "partly_refunded"
  | "refunded"
  | "refund_manual"
  | "disputed";

/**
 * The one status a buyer should read: the order's own answer, in the order the
 * facts win. Terminal beats in progress, money beats delivery, a problem beats
 * the step it was raised on - because a buyer looking at a shipped order with a
 * problem needs to read "problem", and a seller looking at the same order needs
 * the step underneath it, which is why both are returned.
 */
export type OrderHeadline =
  | "awaiting_payment"
  | "placed"
  | "packed"
  | "shipped"
  | "out_for_delivery"
  | "delivered"
  | "problem_reported"
  | "refunded"
  | "cancelled"
  | "closed_unpaid";

export type DerivedOrderState = {
  /** The projection of `orders.status`, or null when no event says. */
  status: string | null;
  /** The projection of `orders.deliveryStatus`, or null when no event says. */
  deliveryStatus: string | null;
  moneyState: OrderMoneyState;
  headline: OrderHeadline;
  problemOpen: boolean;
  caseOpen: boolean;
  refundedMinor: number;
};

const CANCELLED = "Cancelled";

/**
 * Fold the log into the state it implies.
 *
 * The two legacy columns are derived exactly as the writers write them, including
 * the places where the platform's own history is inconsistent: an order closed by
 * a webhook carries "Cancelled" and leaves `deliveryStatus` where it was, while an
 * order cancelled by the shared helper moves both. That is not an endorsement of
 * the inconsistency - it is what makes the replay check able to compare the log
 * against the columns today. Cut 2 collapses the two shapes into one state and
 * this fold loses its `order_closed` arm.
 */
export const deriveOrderState = (events: StoredOrderEvent[]): DerivedOrderState | null => {
  if (!events || events.length === 0) return null;

  const ordered = [...events].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));

  let status: string | null = null;
  let deliveryStatus: string | null = null;
  let moneyState: OrderMoneyState = "unpaid";
  let refundedMinor = 0;
  let problemOpen = false;
  let caseOpen = false;

  for (const event of ordered) {
    const data = (event.data ?? {}) as Record<string, any>;
    switch (event.kind) {
      case "order_placed":
        status = "pending_payment";
        deliveryStatus = "Ordered";
        break;
      case "cod_placed":
        status = "Pending";
        // A cash order is placed without a card settling, so nothing has been
        // paid yet; the cash is collected at the door and confirmed later.
        deliveryStatus = deliveryStatus ?? "Ordered";
        break;
      case "payment_settled":
        status = "Paid";
        moneyState = "paid";
        break;
      case "payment_abandoned":
        status = "abandoned";
        break;
      case "payment_expired":
        status = data.refundAlreadyBack ? CANCELLED : "abandoned";
        break;
      case "completion_refused":
        status = CANCELLED;
        break;
      case "order_closed":
        status = CANCELLED;
        break;
      case "cancelled":
        status = CANCELLED;
        deliveryStatus = CANCELLED;
        break;
      case "cancellation_reverted":
        // The undo restores the pair the cancellation replaced, which is the one
        // fact whose payload is a state: it has nothing else to say.
        status = data.status ?? status;
        deliveryStatus = data.deliveryStatus ?? deliveryStatus;
        break;
      case "ordered":
        deliveryStatus = "Ordered";
        break;
      case "packed":
        deliveryStatus = "Packed";
        break;
      case "shipped":
        deliveryStatus = "Shipped";
        break;
      case "out_for_delivery":
        deliveryStatus = "Out for Delivery";
        break;
      case "delivered":
        deliveryStatus = "Delivered";
        break;
      case "receipt_confirmed":
        status = "Paid";
        moneyState = "paid";
        break;
      case "problem_reported":
        problemOpen = true;
        break;
      case "dispute_resolved":
        problemOpen = false;
        if (data.outcome === "cancelled") {
          status = CANCELLED;
          deliveryStatus = CANCELLED;
        } else {
          status = "Paid";
          moneyState = "paid";
        }
        break;
      case "case_opened":
        caseOpen = true;
        break;
      case "case_closed":
        caseOpen = false;
        break;
      case "case_decided":
        // A decision ends the case; whether it moved money is a refund event.
        caseOpen = false;
        break;
      case "refund_committed":
        moneyState = "refund_pending";
        break;
      case "refund_settled":
        refundedMinor += Math.max(0, Math.round(Number(data.amountMinor ?? 0)));
        moneyState = data.full === true ? "refunded" : "partly_refunded";
        break;
      case "refund_failed":
        moneyState = "refund_manual";
        break;
      case "chargeback_opened":
      case "chargeback_lost":
        moneyState = "disputed";
        break;
      case "chargeback_won":
        // The bank gave the money back, so the dispute is over and what the
        // order kept is what it kept before it.
        moneyState = refundedMinor > 0 ? "partly_refunded" : "paid";
        break;
      default:
        // An unknown kind is not folded into a guess. A log that carries one is
        // a log written by code this file does not know, and the replay check
        // reports the row rather than inventing a state for it.
        break;
    }
  }

  return {
    status,
    deliveryStatus,
    moneyState,
    headline: headlineOf({ status, deliveryStatus, moneyState, problemOpen }),
    problemOpen,
    caseOpen,
    refundedMinor,
  };
};

const headlineOf = (state: {
  status: string | null;
  deliveryStatus: string | null;
  moneyState: OrderMoneyState;
  problemOpen: boolean;
}): OrderHeadline => {
  if (state.status === CANCELLED) return "cancelled";
  if (state.status === "abandoned") return "closed_unpaid";
  if (state.status === "pending_payment") return "awaiting_payment";
  // The money is the outcome, so a refunded order says so even if a problem was
  // raised on it: nothing is left for the buyer to do about the parcel.
  if (state.moneyState === "refunded") return "refunded";
  if (state.problemOpen) return "problem_reported";
  switch (state.deliveryStatus) {
    case "Delivered":
      return "delivered";
    case "Out for Delivery":
      return "out_for_delivery";
    case "Shipped":
      return "shipped";
    case "Packed":
      return "packed";
    default:
      return "placed";
  }
};

/** The words a buyer reads for the headline. Cut 2's copy, kept beside the fold. */
export const ORDER_HEADLINE_LABEL: Record<OrderHeadline, string> = {
  awaiting_payment: "Waiting for payment",
  placed: "Order placed",
  packed: "Packed",
  shipped: "Shipped",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  problem_reported: "Problem reported",
  refunded: "Refunded",
  cancelled: "Cancelled",
  closed_unpaid: "Closed without payment",
};

/** Whether nothing more will happen to an order in this state. */
export const isTerminalHeadline = (headline: OrderHeadline): boolean =>
  headline === "cancelled" || headline === "refunded" || headline === "closed_unpaid";
