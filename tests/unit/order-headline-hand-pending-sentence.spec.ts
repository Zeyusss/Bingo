// What the buyer is told when a hand payout is queued on an order whose log still reads
// `refund_pending`.
//
// The defect, seen on the real page: the headline reads "Refund pending" and the sentence under
// it promises a provider check - "We have not been able to confirm this refund yet. We are still
// watching it, and if we cannot confirm it, our team takes it over." - while the paragraph
// underneath says a person pays it. Two mechanisms for one payment, one above the other.
//
// The fold has one money state for both windows (a refund the provider is completing and a refund
// the queue has taken over both read `refund_pending`), and the fact that tells them apart is the
// row's own `refundStatus`, which the log never sees. `refundViewOf` already accepts that fact as
// `refundHandPaid` and uses it for the settled-figure arm; these cases hold the other arm, the one
// where nothing has moved yet, and the headline that reads it.
//
// Asserted whole rather than by substring: a paraphrase would pass on the sentence this fixes.
import { orderHeadlineForScreen } from "../../packages/utils/order-headline";
import { refundViewOf } from "../../packages/utils/refund-status";
import { orderStatusView } from "../../packages/utils/order-state";

// The hand words, as the copy module writes them. The same sentence the state window prints for
// `manual_pending` (order-state.ts, the refund_pending arm), so the headline and the money line
// cannot describe one payout differently.
const HAND_OWED =
  "The money is still owed to you. Our team pays these back by hand rather than through your payment method.";
const WATCHING =
  "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.";

const handPendingState = (over: Record<string, unknown> = {}) => ({
  status: "Paid",
  deliveryStatus: "Ordered",
  headline: "placed",
  moneyState: "refund_pending",
  refundedMinor: 0,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: false,
  unknownKinds: [],
  ...over,
});

// The row the case decision writes: the fold has a commitment in flight, nothing has settled, and
// the row's own status says the queue is paying it by hand.
const handPendingOrder = () => ({
  status: "Paid",
  refundStatus: "manual_pending",
  paymentMethod: "Credit Card",
  total: 80,
  refundedMinor: 8000,
  refundSettledMinor: 0,
  state: handPendingState(),
});

it("says a person pays it when the row is hand-pending and nothing has moved", () => {
  const view = refundViewOf(handPendingOrder() as never, { refundHandPaid: true });

  expect(view.kind === "status" ? view.line : null).toBe(HAND_OWED);
});

it("keeps the watching sentence for a row that is genuinely with the provider", () => {
  // The control: the same fold state without the row's hand status. This is the row the watching
  // sentence was written for, and the fix must not take it away from that row.
  const view = refundViewOf(
    { ...handPendingOrder(), refundStatus: "pending" } as never,
    { refundHandPaid: false },
  );

  expect(view.kind === "status" ? view.line : null).toBe(WATCHING);
});

it("puts the hand sentence on the headline the page and the order lists print", () => {
  // The surface, not only the resolver: the headline is what the buyer's page prints for the
  // label and the sentence, and what the buyer's and the seller's order lists print for the row.
  const order = handPendingOrder();
  const view = orderHeadlineForScreen(order.state as never, order as never, {}, { refundHandPaid: true });

  expect(view.sentence).toBe(HAND_OWED);
  expect(view.label).toBe("Refund by hand");
  expect(view.sentence).not.toContain("still watching it");
});

it("names the part that came back when the row is hand-pending and something settled", () => {
  // The same row with 30.00 already paid back by hand. The whole-order sentence would say all of it
  // is still owed over a record that says part of it moved; the hand states answer this shape with
  // the part and the rest, and this arm must reach the same sentence.
  const order = { ...handPendingOrder(), refundSettledMinor: 3000 };
  const view = refundViewOf(order as never, { refundHandPaid: true });

  const line = view.kind === "status" ? view.line : null;
  expect(line).toBe(
    "30.00 EGP of the 80.00 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.",
  );
  expect(line).not.toContain("The money is still owed to you.");
});

it("keeps the settled sentence when a hand-pending row's log says the refund came back in full", () => {
  // The row the provider settles while a case still holds it: the case recorded the money as owed,
  // the provider then refunded the whole charge, so the marker is at the total and the row's own
  // status is still `manual_pending` until the settle route closes it. The hand arm below is gated
  // on the fold still reading `pending`, and this is the row that gate is for: without it the buyer
  // is told the money is still owed over a log that says all of it came back.
  const order = {
    ...handPendingOrder(),
    refundSettledMinor: 8000,
    state: handPendingState({ moneyState: "refunded", refundedMinor: 8000 }),
  };
  const view = refundViewOf(order as never, { refundHandPaid: true });

  expect(view.kind).toBe("status");
  expect(view.kind === "status" ? view.status : null).toBe("refunded");
  const line = view.kind === "status" ? view.line : null;
  expect(line).toBe(
    "The refund is complete: it has gone back to your payment method, and it can take 5 to 10 business days to show in your bank or wallet, depending on your provider.",
  );
  expect(line).not.toBe(HAND_OWED);
});

it("gives the money line the part sentence, not the whole-order one, on a part-settled hand row", () => {
  // The page prints the state form under this headline, so a money line claiming the whole payment
  // is still owed would sit two lines under a sentence naming the part that came back.
  const view = orderStatusView(handPendingState({ refundedMinor: 3000 }) as never, {
    refundHandPaid: true,
    totalMajor: 80,
  } as never);

  expect(view.lines).toContain(
    "30.00 EGP of the 80.00 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.",
  );
  expect(view.lines).not.toContain(HAND_OWED);
});

// The producer, not only the reader (row 2346's refusal). The page's failing case builds its payload
// by hand, so it proves the page reads a code the fixture wrote and cannot prove the service writes
// one. Dropping `key: ordinary.key` from the status arm left every case green: the page would be told
// "not comparable" by a producer that dropped the field, both statements would print again, and the
// suite would say nothing. These two hold the producer end.
describe("the headline carries the code of the sentence it renders", () => {
  const paidState = {
    status: "Paid",
    deliveryStatus: "Processing",
    headline: "placed",
    moneyState: "paid",
    refundedMinor: 0,
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    wasDelivered: false,
    unknownKinds: [],
  };

  it("sets key from the status view on the ordinary arm", () => {
    const order = {
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 500,
      refundedMinor: 0,
      refundSettledMinor: 0,
      state: paidState,
    };

    const view = orderHeadlineForScreen(order.state as never, order as never, {}, {});

    // The code the status view chose, carried out rather than dropped. Asserted against the status
    // view's own answer, so the two cannot drift into two vocabularies.
    const statusView = orderStatusView(order.state as never, { totalMajor: order.total });
    expect(statusView.key).toBe("paid_in_progress");
    expect(view.key).toBe(statusView.key);
    expect(view.sentence).toBe(statusView.sentence);
  });

  it("carries the code on the step arm whose sentence slot the status view filled", () => {
    // The disputed-payment arm: the money fact takes the label and the refund detail, and the status
    // view's own sentence keeps the sentence slot - so the code has to follow it there. Dropping the
    // `sentenceSource === "state"` branch leaves this green only if the code was never needed, which
    // is the claim this case refuses.
    const order = {
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 500,
      refundedMinor: 0,
      refundSettledMinor: 0,
      state: { ...paidState, moneyState: "disputed" },
    };

    const view = orderHeadlineForScreen(order.state as never, order as never, {}, {});

    const statusView = orderStatusView(order.state as never, { totalMajor: order.total });
    expect(statusView.key).toBe("paid_in_progress");
    expect(view.key).toBe(statusView.key);
    expect(view.sentence).toBe(statusView.sentence);
  });

  it("leaves key absent on an arm whose sentence is not the status view's", () => {
    // The buyer-only placed copy: the sentence slot is emptied for the seller's lists, so there is
    // no code to carry. Absent is the answer the page reads as "not comparable", and it must stay
    // absent rather than borrowing the status view's code for a sentence it is not printing.
    // The state is chosen so the status view DOES have a code: a cash order whose payment term the
    // buyer-only copy drops the sentence for. Against a state whose status view has no code, "absent"
    // and "borrowed an undefined code" are the same assertion, which is what the first version of this
    // case could not tell apart.
    const order = {
      status: "Paid",
      paymentMethod: "Cash on delivery",
      total: 500,
      refundedMinor: 0,
      refundSettledMinor: 0,
      state: { ...paidState, moneyState: "unpaid", paymentTerms: "cod" },
    };

    const view = orderHeadlineForScreen(order.state as never, order as never, {}, {});

    const statusView = orderStatusView(order.state as never, { totalMajor: order.total, cashOnDelivery: true });
    expect(statusView.key).toBe("cash_instruction");
    expect(view.sentence).toBe("");
    expect(view.key).toBeUndefined();
  });

  it("borrows the status view's key on a partly-refunded order whose total is not positive", () => {
    // The arm at packages/utils/order-headline.ts:214 is reachable only when the total is not
    // positive, because on an ordinary total the code leaves at the branch above (:205) with the
    // partial line already chosen. A fully discounted order is that shape and a 100% coupon makes
    // it real, so the case is written on purpose rather than arriving as a side effect of another
    // state: total 0, nothing refunded, and a fold that says partly_refunded.
    //
    // And this case is why row 2266's map is guarded on the refunded figure rather than on the
    // state alone: `partly_refunded` with nothing refunded would otherwise print "Part of this
    // order's payment has been refunded" to a buyer who has had no money back - the defect the
    // cut removes, inverted. Expecting `refund_in_progress` here would have enshrined that false
    // sentence in a case. The state itself is wrong on this shape, which is a separate row.
    const order = {
      status: "Paid",
      paymentMethod: "Credit Card",
      total: 0,
      refundedMinor: 0,
      refundSettledMinor: 0,
      state: { ...paidState, headline: "placed", moneyState: "partly_refunded" },
    };

    const view = orderHeadlineForScreen(order.state as never, order as never, {}, {});

    const statusView = orderStatusView(order.state as never, { totalMajor: order.total });
    expect(statusView.key).toBe("paid_in_progress");
    expect(view.key).toBe("paid_in_progress");
    // The sentence is the status view's, not the refund reader's line: this arm borrows both.
    expect(view.sentence).toBe(statusView.sentence);
  });
});
