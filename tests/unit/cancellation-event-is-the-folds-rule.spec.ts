// The detail read named who cancelled from `kind === "cancelled"` alone, and the fold cancels
// on four other shapes. The one that reaches a seller is `dispute_resolved` with outcome
// "cancelled": it sets status and deliveryStatus to Cancelled, so the seller's order page draws
// its cancelled block on a row whose only cancellation-shaped event is a dispute resolution -
// and the page named nobody, which is the state the 1431 cut exists to end.
//
// This pins the predicate to the fold rather than to a list someone remembered: every kind in
// ORDER_EVENT_KINDS is applied to a paid order and the two answers must agree, and the arms whose
// answer depends on their payload get their own rows.
import { ORDER_EVENT_KINDS, applyOrderEvent, isCancellationEvent } from "@packages/utils/order-state";

const PAID = { status: "Paid", deliveryStatus: "Ordered" } as any;

const foldCancels = (kind: string, data: Record<string, any> = {}) =>
  applyOrderEvent(PAID, { kind, data } as any).status === "Cancelled";

const event = (kind: string, data: Record<string, any> = {}) => ({ kind, data });

it("agrees with the fold for every event kind the log can hold", () => {
  for (const kind of ORDER_EVENT_KINDS) {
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
