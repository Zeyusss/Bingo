import { orderHeadlineForScreen } from "@packages/utils/order-headline";
import {
  isCancellationCause,
  isCancellationEvent,
  type StoredOrderEvent,
  type DerivedOrderState,
  type OrderEventActor,
} from "@packages/utils/order-state";
import { refundSweepStoppedBy, type RefundSweepGuardRow } from "@packages/utils/refund-sweep";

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
  stateProjection?: unknown;
  stateVersion?: number | null;
  paymentMethod?: string | null;
  refundStatus?: string | null;
  refundSettledMinor?: number | null;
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
) {
  // These facts feed the existing refund reader. The raw case state, banking flags,
  // ledger refs and cached snapshot do not belong in the returned display view.
  const refundFacts = {
    refundStatus: order.refundStatus,
    refundSettledMinor: order.refundSettledMinor,
    paymentMethod: order.paymentMethod,
    total: order.total,
    refundSweepStopped: refundSweepStoppedBy(order),
    refundMethod: handPaid ? "cash" as const : "card" as const,
    refundFailed: refundCase?.refundStatus === "failed",
    caseDecision: refundCase?.decisionOutcome ? {
      outcome: refundCase.decisionOutcome,
      reasonCode: refundCase.reasonCode,
    } : null,
  };
  return orderHeadlineForScreen(state, refundFacts, cancellation);
}
