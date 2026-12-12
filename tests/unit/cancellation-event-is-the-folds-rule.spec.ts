// The detail read named who cancelled from `kind === "cancelled"` alone, and the fold cancels
// on four other shapes. The one that reaches a seller is `dispute_resolved` with outcome
// "cancelled": it sets status and deliveryStatus to Cancelled, so the seller's order page draws
// its cancelled block on a row whose only cancellation-shaped event is a dispute resolution -
// and the page named nobody, which is the state the 1431 cut exists to end.
//
// This pins the predicate to the fold rather than to a list someone remembered: every kind in
// ORDER_EVENT_KINDS is applied to a paid order and the two answers must agree, and the arms whose
// answer depends on their payload get their own rows.
import {
  KNOWN_ORDER_EVENT_KINDS,
  ORDER_EVENT_KINDS,
  applyOrderEvent,
  isCancellationEvent,
} from "@packages/utils/order-state";

const PAID = { status: "Paid", deliveryStatus: "Ordered" } as any;

// The comparison reads both fields. Every arm that cancels the delivery also cancels the status
// today, so there is no live hole in reading the status alone - but an arm that moved only
// deliveryStatus would be invisible to a status-only comparison, and that is exactly the kind of
// arm the seller's page draws its cancelled block from.
const foldCancels = (kind: string, data: Record<string, any> = {}) => {
  const folded = applyOrderEvent(PAID, { kind, data } as any);
  return folded.status === "Cancelled" || folded.deliveryStatus === "Cancelled";
};

const event = (kind: string, data: Record<string, any> = {}) => ({ kind, data });

it("walks the list the fold is checked against, and the other list names the same kinds", () => {
  // KNOWN_ORDER_EVENT_KINDS is the universe the fold is already pinned to:
  // order-state-fold-reduce.spec.ts slices the source of applyOrderEvent, takes every `case`
  // label out of it and compares the set with this list. Walking that list means the universe
  // here is the fold's own, so an author adding a cancellation arm has to add it to the fold and
  // to KNOWN_ORDER_EVENT_KINDS to stay green - and this spec then sees it without being told.
  // ORDER_EVENT_KINDS is a second copy with the same members in a different order; the line
  // below keeps them from drifting apart without depending on which one is authoritative.
  expect([...ORDER_EVENT_KINDS].sort()).toEqual([...KNOWN_ORDER_EVENT_KINDS].sort());
  for (const kind of KNOWN_ORDER_EVENT_KINDS) {
    const answered = isCancellationEvent(event(kind));
    const folded = foldCancels(kind);
    expect({ kind, answered }).toEqual({ kind, answered: folded });
  }
});

it("agrees with the fold on the two arms whose answer is in the payload", () => {
  const shapes = [
    event("dispute_resolved", { outcome: "cancelled" }),
    event("dispute_resolved", { outcome: "delivered" }),
    event("payment_expired", { refundAlreadyBack: true }),
    event("payment_expired", { refundAlreadyBack: false }),
    event("payment_expired", {}),
  ];
  for (const e of shapes) {
    expect({ shape: e, cancels: isCancellationEvent(e) }).toEqual({
      shape: e,
      cancels: foldCancels(e.kind, e.data),
    });
  }
});

it("counts the dispute resolution a seller is looking at as a cancellation", () => {
  // The shape resolveDeliveryDispute writes when it cancels and refunds.
  expect(isCancellationEvent(event("dispute_resolved", { outcome: "cancelled" }))).toBe(true);
  // And the shape that resolves the same dispute the other way, which is not one.
  expect(isCancellationEvent(event("dispute_resolved", { outcome: "delivered" }))).toBe(false);
});

it("does not count an event that only reads like one", () => {
  expect(isCancellationEvent(event("cancellation_reverted"))).toBe(false);
  expect(isCancellationEvent(event("case_closed"))).toBe(false);
  expect(isCancellationEvent(event("refund_settled", { amountMinor: 500, full: true }))).toBe(false);
});
