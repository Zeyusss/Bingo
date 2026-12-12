// The buyer's cancelled sentence had arms for a shop an operator closed, an order a newer
// checkout replaced, and a payment that never completed. #1545 added a fourth cause - a
// delivered cash order closed because the cash was never collected - and the buyer read "This
// order was cancelled." while the notification that brought them to the page said "Nothing was
// charged for it". The screen was quieter than the message.
//
// Whole strings, as the sibling cases in order-status-view.spec.ts are: a fragment goes green on
// a sentence that says the same thing wrongly, and a negative one goes green on silence.
import {
  ARRIVED_BEFORE_ORDER_ENDED_LINE,
  deriveOrderState,
  orderStatusView,
  type DerivedOrderState,
  type StoredOrderEvent,
} from "@packages/utils/order-state";

const AT = new Date("2026-12-08T10:00:00.000Z");

const ev = (
  seq: number,
  kind: string,
  extra: Partial<StoredOrderEvent> = {}
): StoredOrderEvent => ({ seq, kind, actorType: "system", at: AT, data: null, ...extra });

const fold = (events: StoredOrderEvent[]): DerivedOrderState => {
  const state = deriveOrderState(events);
  if (!state) throw new Error("the log folded to nothing; this row expects a state");
  return state;
};

// The log the close leaves: a cash order placed, delivered, and closed by the seller with the
// cause on the event. No money event anywhere, which is the shape's whole point.
const CLOSED_UNCOLLECTED = [
  ev(1, "cod_placed"),
  ev(2, "delivered"),
  ev(3, "order_closed", { actorType: "seller", data: { cause: "cod_uncollected" } }),
];

it("tells the buyer the cash was never collected and nothing was charged", () => {
  const view = orderStatusView(fold(CLOSED_UNCOLLECTED), {
    cancelledBy: "seller",
    cancelledCause: "cod_uncollected",
  });
  expect(view.label).toBe("Cancelled");
  expect(view.sentence).toBe(
    "The cash for this order was never collected, so it was closed. Nothing was charged.",
  );
  // The delivery fact is still said, by the line the fold already pushes under an ended order.
  expect(view.lines).toEqual([ARRIVED_BEFORE_ORDER_ENDED_LINE]);
  expect(ARRIVED_BEFORE_ORDER_ENDED_LINE).toBe("Your parcel arrived.");
});

it("keeps the plain sentence when the cause is not on the record", () => {
  const view = orderStatusView(fold(CLOSED_UNCOLLECTED), {
    cancelledBy: "seller",
    cancelledCause: null,
  });
  expect(view.sentence).toBe("This order was cancelled.");
});

it("still says nothing was charged on the other unpaid close, unchanged", () => {
  // The neighbouring cause keeps its own sentence, so the new arm did not take its rows.
  const view = orderStatusView(
    fold([ev(1, "order_placed"), ev(2, "payment_settled"), ev(3, "order_closed", { actorType: "provider" })]),
    { cancelledBy: "provider", cancelledCause: "intent_cancelled" },
  );
  expect(view.sentence).toBe(
    "The payment didn't go through, so this order was cancelled. Nothing was charged.",
  );
});
