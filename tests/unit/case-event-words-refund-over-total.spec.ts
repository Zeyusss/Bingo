// The case timeline's line for a refund that took an order past its total.
//
// `case-decision.ts` writes `refund_over_total` when a decision's refund is recorded and the order's
// refunded total then stands past what the order is worth: the money has already left, so it is
// recorded, and the note asks a person to look. Nothing tested that kind - a search for it under
// tests/ returns nothing - so the arm in `eventWords` could be deleted and the admin would read the
// raw token, "refund over total", in the one line that asks them to look at an over-refund.
//
// The event below is the row the writer creates, field for field: a system actor, the amount, and the
// note carrying the two figures. It is written here rather than through the decision path because the
// sentence is what this pins, and the decision path is driven by its own cases.
import { eventWords } from "../../apps/admin-ui/src/utils/case-words";

describe("the admin's words for a refund that took an order past its total", () => {
  const event = {
    kind: "refund_over_total",
    actorType: "system",
    actorId: null,
    amountMinor: 2500,
    note: "This decision took order order-1 past its total: 12500 minor units is recorded against an order worth 10000. The money had already left, so it is recorded; a person should look.",
  };

  it("says what happened rather than printing the raw kind", () => {
    const words = eventWords(event.kind, event);
    expect(words).toBe("A refund would have gone over the order total");
    expect(words).not.toBe("refund over total");
  });
});
