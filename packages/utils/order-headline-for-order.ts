import { orderHeadlineForScreen } from "./order-headline";
import {
  isCancellationCause,
  isCancellationEvent,
  type StoredOrderEvent,
  type DerivedOrderState,
  type OrderEventActor,
} from "./order-state";
import { refundSweepStoppedBy, type RefundSweepGuardRow } from "./refund-sweep";
import { providerRefusedRefund, providerRefusalOf } from "./refund-refusal";

export const HEADLINE_EVENT_SELECT = { seq: true, kind: true, actorType: true, at: true, data: true } as const;
export const HEADLINE_CASE_SELECT = { refundStatus: true, decisionOutcome: true, decidedAt: true, reasonCode: true } as const;
export const HEADLINE_CASH_ENTRY = "cod_settlement" as const;

export const storedHeadlineEvent = (row: Omit<StoredOrderEvent, "data"> & { data?: unknown }): StoredOrderEvent => ({
  seq: row.seq,
  kind: row.kind,
  actorType: row.actorType,
  at: row.at,
  data: row.data && typeof row.data === "object" && !Array.isArray(row.data)
    ? row.data as Record<string, unknown>
    : null,
});

export function cancellationForHeadline(events: StoredOrderEvent[]) {
  const event = [...events].reverse().find(isCancellationEvent);
  const cause: unknown = event?.data?.cause;
  const refunded: unknown = event?.data?.refunded;
  return {
    cancelledBy: (event?.actorType ?? null) as OrderEventActor | null,
    cancelledCause: isCancellationCause(cause) ? cause : null,
    cancelledRefunded: typeof refunded === "boolean" ? refunded : null,
  };
}

type HeadlineOrder = RefundSweepGuardRow & {
  deliveryStatus?: string | null;
  // The lifecycle column, which is a different fact from the delivery column above: on a legacy
  // row with no log those two are the only facts there are, and they can disagree - a cancelled
  // order whose delivery column still holds the step the parcel reached. The record step reads
  // this one first for exactly that reason.
  status?: string | null;
  stateProjection?: unknown;
  stateVersion?: number | null;
  paymentMethod?: string | null;
  refundStatus?: string | null;
  refundSettledMinor?: number | null;
  /**
   * The decision's commitment, in piastres. Declared here rather than reached for with a cast: the
   * facts object below is what the money outcome reads, and a field read off the row through a cast
   * is a field this type does not promise, so a caller could stop selecting it and the reader would
   * quietly price the row from two columns instead of four.
   */
  refundedMinor?: number | null;
  /**
   * The mark that says the columns cannot be priced, for the same reason: money moved and nobody
   * recorded how much, so a completion sentence built from the figures on this row is a guess.
   */
  refundUnattributedAt?: Date | string | null;
  // A provider refund this door attempted and the provider refused. Read for the failure
  // sentence the same way a case's own `failed` answer is, because the door that makes the
  // call with no case behind it is the shape that used to reach the buyer with nothing said.
  refundProviderRefusedAt?: Date | string | null;
  total?: number | null;
};

type HeadlineCase = {
  refundStatus: string | null;
  decisionOutcome: string | null;
  decidedAt: Date | null;
  reasonCode: string | null;
};

export function readHeadlineForOrder(
  order: HeadlineOrder,
  state: DerivedOrderState | null,
  refundCase: HeadlineCase | null | undefined,
  handPaid: boolean,
  cancellation?: ReturnType<typeof cancellationForHeadline>,
  /** Who the payload is for. Defaults to staff, so no caller gets the buyer's copy by accident. */
  audience: "buyer" | "staff" = "staff",
) {
  // These facts feed the existing refund reader. The raw case state, banking flags,
  // ledger refs and cached snapshot do not belong in the returned display view.
  const refundFacts = {
    refundStatus: order.refundStatus,
    // The two the money outcome now reads beside the status: the settled figure, and the mark that
    // says nobody knows whether it moved. Without the mark a headline could say "the refund is
    // complete" on a row where the money's movement is unconfirmed, which is the one thing the
    // mark exists to prevent.
    refundSettledMinor: order.refundSettledMinor,
    refundedMinor: order.refundedMinor,
    refundUnattributedAt: order.refundUnattributedAt,
    paymentMethod: order.paymentMethod,
    total: order.total,
    refundSweepStopped: refundSweepStoppedBy(order),
    refundMethod: handPaid ? "cash" as const : "card" as const,
    // The stamp is an attempt record and outlives the refund, so it is read through the one helper
    // that pairs it with the status a refusal leaves behind (`refund-refusal.ts`). Read raw, it made
    // a refunded order's headline say the refund failed; what held that back was two arms' ordering,
    // not the field.
    // The refusal, answered here on the whole row because the facts below are a projection and the
    // column itself must not leave `refund-refusal.ts`. Without this the answer lived only inside
    // `refundFailed`, which cannot tell a provider's no from a case's failed answer, so a refused
    // row's card said "Refund by hand" over a list that said "Refund refused".
    refundProviderRefused: providerRefusedRefund(order),
    refundFailed: refundCase?.refundStatus === "failed" || providerRefusalOf(order) !== null,
    caseDecision: refundCase?.decisionOutcome ? {
      outcome: refundCase.decisionOutcome,
      reasonCode: refundCase.reasonCode,
    } : null,
  };
  // The row's own delivery column, for the one case the fold cannot answer: an order placed
  // before the log existed. It is not a second reading of the status - the fold wins wherever
  // it speaks - it is the only reading left on a row with no history.
  return orderHeadlineForScreen(state, refundFacts, cancellation, {
    deliveryStatus: order.deliveryStatus ?? null,
    // The status column, for the same no-log row: a cancelled order whose delivery column still
    // says Shipped printed "Shipped" above "this order was cancelled". The headline answers from
    // the status first there, which is what the late line and the estimate already do.
    status: order.status ?? null,
    // The window the fold could not carry until it read the commitment's own window, and it is NOT
    // the `handPaid` argument above: that one is a `cod_settlement` ledger row, the fact the cash
    // clause names its rail from, and a row can be hand-pending with no ledger row yet because the
    // payout has not been recorded. The fold answers it now - a `refund_committed` carrying
    // `window: "manual_pending"` folds to that state - so the log is read first. The column stays
    // as the fallback for the two shapes the log cannot answer: a row with no log at all, and the
    // handoff write, which sets `manual_pending` on the column before any event names the new
    // window. Two facts, two names - passing the ledger one here would leave this row reading the
    // provider sentence and would put the hand sentence on a cash order whose refund is with the
    // provider.
    refundHandPaid:
      state?.moneyState === "manual_pending" || order.refundStatus === "manual_pending",
  }, audience);
}
