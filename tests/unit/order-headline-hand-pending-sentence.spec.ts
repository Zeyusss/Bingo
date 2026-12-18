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
