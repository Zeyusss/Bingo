// ORD-9502579: a legacy order with no event log, whose status column says Cancelled and whose
// delivery column still says Shipped, printed "Shipped" as its headline directly above "This order
// was cancelled, so there is nothing to claim for." Two lines on one screen, one of them false.
//
// The headline was reading the wrong column on this row. The fold has nothing (no events), so the
// reader falls to the record step, and the record step asked the delivery column - the step the
// parcel last reached - while the ending lives on the status column. The step is what the parcel
// did; the status is what became of the order, and on a cancelled row those disagree by design.
//
// The precedence is not a preference, it is what the rest of the page already does: after #2578 the
// late line and the estimate are both answered from the status column ahead of the delivery column,
// so a headline answering from the delivery column first was the one part of the screen disagreeing
// with the others.
//
// ORD-1048 is the control: the same no-log shape, status Paid, delivery column Shipped. Its
// headline, late line and estimate must all stay exactly as they were, because nothing about a
// paid order's record changed here.
import { LEGACY_NO_PROGRESS_SENTENCE, LEGACY_RECORD_SENTENCE, recordStepHeadline } from "../../packages/utils/order-headline";
import { readHeadlineForOrder } from "../../packages/utils/order-headline-for-order";

// The row the order service hands the reader: no `stateProjection`, so the fold is empty and the
// only facts left are the two columns. Nothing else is set, because a legacy row has nothing else.
const legacyRow = (over: Record<string, unknown> = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  deliveryStatus: "Shipped",
  paymentMethod: "Credit Card",
  total: 200,
  refundStatus: null,
  refundedMinor: 0,
  refundSettledMinor: null,
  ...over,
});

// The buyer's reading, through the path the order controller and the seller dashboard both use.
const headline = (over: Record<string, unknown> = {}, audience: "buyer" | "staff" = "buyer") =>
  readHeadlineForOrder(legacyRow(over) as never, null, null, false, undefined, audience);

describe("a no-log order whose status and delivery columns disagree", () => {
  it("prints the ending the status column holds, not the step the parcel reached", () => {
    const view = headline({ status: "Cancelled", deliveryStatus: "Shipped" });

    expect(view.label).toBe("Cancelled");
    expect(view.label).not.toBe("Shipped");
    // The sentence is the page's own limit sentence, not the record sentence: the record sentence
    // says "this is the step its record shows", and with a cancellation over it that calls the
    // cancellation a step. This one claims only what is true here - no history, so no progress.
    expect(view.sentence).toBe(LEGACY_NO_PROGRESS_SENTENCE);
    expect(view.sentence).not.toBe(LEGACY_RECORD_SENTENCE);
    expect(view.recordStep).toBe(true);
    expect(view.buyerUpdate).toBe(false);
  });

  it("says the same thing for the staff reading, because the fact is the same fact", () => {
    // The label here is the order's status, not one of the buyer-only words, so an audience that
    // was never given this cut's copy still reads the truth.
    expect(headline({ status: "Cancelled", deliveryStatus: "Shipped" }, "staff").label).toBe("Cancelled");
  });

  it("still answers when the delivery column says nothing at all", () => {
    // Before this cut this row printed "We cannot show this order's status." - the record step
    // refused it because the delivery column was silent, though the status column had the ending.
    const view = headline({ status: "Cancelled", deliveryStatus: null });

    expect(view.label).toBe("Cancelled");
    expect(view.sentence).toBe(LEGACY_NO_PROGRESS_SENTENCE);
    expect(view.recordStep).toBe(true);
  });
});

describe("the control row, which this cut must not move", () => {
  it("keeps the step for a paid order whose delivery column still says Shipped", () => {
    const view = headline({ status: "Paid", deliveryStatus: "Shipped" });

    expect(view.label).toBe("Shipped");
    expect(view.sentence).toBe(LEGACY_RECORD_SENTENCE);
    expect(view.recordStep).toBe(true);
  });

  it("keeps the step for a row served without a status column", () => {
    // A payload from a service that predates the field - the rolling-deploy shape. Absent must
    // behave exactly as the delivery column alone did, or the cut would change rows it never read.
    const view = readHeadlineForOrder(legacyRow({ status: undefined }) as never, null, null, false, undefined, "buyer");

    expect(view.label).toBe("Shipped");
    expect(view.sentence).toBe(LEGACY_RECORD_SENTENCE);
  });
});

describe("the record step's own precedence", () => {
  it("answers cancelled from the status argument and the step from the delivery argument", () => {
    expect(recordStepHeadline("Shipped", "Cancelled")?.label).toBe("Cancelled");
    expect(recordStepHeadline("Shipped", "Paid")?.label).toBe("Shipped");
    expect(recordStepHeadline("Packed", "Pending")?.label).toBe("Packed");
  });

  it("keeps the delivery-column reading when no status is passed, which is every other caller", () => {
    // The two-argument call is the new one; the one-argument call is what the page and the older
    // readers still make, and it must not lose the step it had.
    expect(recordStepHeadline("Shipped")?.label).toBe("Shipped");
    expect(recordStepHeadline("Shipped")?.recordStep).toBe(true);
    expect(recordStepHeadline(undefined)).toBeNull();
  });
});
