// What the buyer is told about the money when a hand payout sits on an order that has already
// returned part of the payment.
//
// The defect: a cancel on a partly refunded order wrote `refundStatus: "manual"`, and the buyer
// was told "The automatic refund did not go through. It is still owed, and our team pays these
// back by hand" - at the moment the record said one settled (fixture ORD-9301981, and the same
// line on the ORD-1205 clone, where the row carries 150.00 of 500.00 settled).
//
// Both sentences are asserted whole, at the two readings that put words on a screen:
// `refundViewOf`, which every refund surface asks, and `orderHeadlineForScreen`, which builds the
// sentence the buyer's page and the order list print. A test that paraphrased the sentence would
// pass on the old wording too, which is what shipped the false one.
import { orderHeadlineForScreen } from "../../packages/utils/order-headline";
import { refundViewOf } from "../../apps/user-ui/src/shared/refund-status";

// Both clauses name their quantity: the figure that came back against the order total, and the
// remainder as the rest of that total. "The rest" with no basis is what let this sentence read as
// a disagreement with the seller's payments table, whose Owed back column speaks about the cap the
// queue recorded rather than about the order total.
const PART_BACK_PRICED =
  "150.00 EGP of the 500.00 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.";
const PART_BACK_UNPRICED =
  "Part of the 80.00 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.";
const WHOLE_ORDER_MANUAL =
  "The money is still owed to you. Our team pays these back by hand rather than through your payment method.";

const state = (over: Record<string, any> = {}) => ({
  status: "Paid",
  deliveryStatus: "Ordered",
  headline: "placed",
  moneyState: "partly_refunded",
  refundedMinor: 0,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: false,
  unknownKinds: [],
  ...over,
});

it("names the amount that came back when the record carries it", () => {
  // The ORD-1205 shape: the settlement recorded its figure, and the status a cancel or a
  // given-up sweep writes sits over it.
  const view = refundViewOf({
    status: "Paid",
    refundStatus: "manual",
    paymentMethod: "Credit Card",
    total: 500,
    refundSettledMinor: 15000,
    state: state(),
  } as any);

  expect(view.kind === "status" ? view.line : null).toBe(PART_BACK_PRICED);
});

it("says the part came back without inventing a figure the record does not carry", () => {
  // The amountless shape: the log folds to partly_refunded and the marker is zero. Printing a
  // zero here is the figure the provider never reported.
  const view = refundViewOf({
    status: "Cancelled",
    refundStatus: "manual",
    paymentMethod: "Credit Card",
    total: 80,
    refundSettledMinor: 0,
    state: state({ status: "Cancelled", deliveryStatus: "Cancelled", headline: "cancelled" }),
  } as any);

  expect(view.kind === "status" ? view.line : null).toBe(PART_BACK_UNPRICED);
});

it("puts that sentence on the headline the buyer's page and the order list print", () => {
  // The surface, not only the resolver: the headline is what the page shows when the order's
  // state carries the money fact, and what the list prints for the row.
  const view = orderHeadlineForScreen(
    state() as any,
    {
      status: "Paid",
      refundStatus: "manual",
      paymentMethod: "Credit Card",
      total: 500,
      refundSettledMinor: 15000,
      state: state(),
    } as any,
  );

  expect(view.sentence).toBe(PART_BACK_PRICED);
  // The claim the old sentence made, which this record contradicts.
  expect(view.sentence).not.toContain("did not go through");
});

it("keeps the whole-order sentence when nothing has come back", () => {
  // The control: the new arm must not rewrite the sentence on the row it was written for - a
  // refund that failed with no money back is exactly what that line is for.
  const view = refundViewOf({
    status: "Cancelled",
    refundStatus: "manual",
    paymentMethod: "Credit Card",
    total: 80,
    refundSettledMinor: 0,
    state: state({ status: "Cancelled", deliveryStatus: "Cancelled", headline: "cancelled", moneyState: "paid" }),
  } as any);

  expect(view.kind === "status" ? view.line : null).toBe(WHOLE_ORDER_MANUAL);
});
