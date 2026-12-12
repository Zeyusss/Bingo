/** @jest-environment jsdom */
// Row 1431, the second half. The seller's order page told them a cancelled order could not
// move from that screen and stopped there, so a seller could not tell their own cancellation
// from a buyer's or the platform's. The order service reads the `cancelled` event's actor for
// every audience (orders.ts:4387) and the buyer's page has used it since; the seller's page
// is the screen that shows the cancelled order and named nobody.
//
// Rendered at the DOM: the sentence that stays, and the one that now follows it.
import { render, screen, cleanup } from "@testing-library/react";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "order-1" }),
  useRouter: () => ({ push }),
}));

const get = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), put: jest.fn(), post: jest.fn(), delete: jest.fn() },
}));

import OrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

const order = (extra: any = {}) => ({
  id: "order-1",
  deliveryStatus: "Cancelled",
  status: "Cancelled",
  total: 500,
  createdAt: "2026-12-09T10:00:00.000Z",
  items: [],
  shippingAddress: { name: "Buyer", street: "1 Road", city: "Cairo", zip: "1", country: "EG" },
  paidAt: "2026-12-09T10:00:00.000Z",
  ...extra,
});

const renderOrder = async (body: any) => {
  get.mockResolvedValue({ data: { order: body } });
  render(<OrderPage />);
  await screen.findByText("Order Items");
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("says the buyer cancelled it when the buyer did, and puts the reason before the wall", async () => {
  await renderOrder(order({ cancelledBy: "buyer" }));
  const who = screen.getByTestId("status-cancelled-by");
  const wall = screen.getByTestId("status-cancelled");
  expect(who.textContent).toBe("The buyer cancelled this order.");
  expect(wall.textContent).toContain("Nothing on this screen can put it back");
  // The order of the two lines is the row: a constraint printed before its reason is a dead
  // end followed by its explanation. The cause comes first in the document, and the block
  // reads "The buyer cancelled this order. Nothing on this screen can put it back."
  expect(
    who.compareDocumentPosition(wall) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect((who.parentElement as HTMLElement).textContent).toBe(
    "The buyer cancelled this order.Nothing on this screen can put it back.",
  );
});

it("says the platform cancelled it when an operator did", async () => {
  await renderOrder(order({ cancelledBy: "admin" }));
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The platform cancelled this order.",
  );
});

it("says the platform cancelled it when the expiry decision did", async () => {
  await renderOrder(order({ cancelledBy: "system" }));
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The platform cancelled this order.",
  );
});

// A provider cancellation is four writes with three stories, and the money is what tells them
// apart. Each payload gets its own case, because a case per sentence is what let the first version
// through: it pinned "the payment didn't go through" for one payload and the sentence was false on
// the three that refunded the payment.
it("says the payment never completed when Stripe cancelled an unpaid intent", async () => {
  // `data: { reason }` - no `refunded` at all: the intent was cancelled before it completed.
  await renderOrder(
    order({ status: "Cancelled", deliveryStatus: "Ordered", cancelledBy: "provider", cancelledRefunded: null }),
  );
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The buyer's payment didn't go through, so this order was cancelled.",
  );
  expect(screen.queryByText("This order was cancelled.")).toBeNull();
});

it("centres both lines, so a wrapped cause lines up with the wall under it", async () => {
  // jsdom has no layout, so this pins the mechanism and not the pixels: the cause is the one
  // sentence in this block that wraps at 390, and a wrapped span whose lines start at the left
  // edge under a centred single line reads as a mistake. Both lines carry text-center, so the
  // wrapped one is centred as text the way the single lines are centred as boxes. The render at
  // 390 is the UI lane's check; this is the line that fails if the class is dropped.
  await renderOrder(
    order({ status: "Cancelled", deliveryStatus: "Ordered", cancelledBy: "provider", cancelledRefunded: true }),
  );
  for (const id of ["status-cancelled-by", "status-cancelled"]) {
    const classes = Array.from(screen.getByTestId(id).classList);
    expect({ id, centred: classes.includes("text-center") }).toEqual({ id, centred: true });
  }
});

// Row 2222: the cause the writer records, one case per cause the four closes can produce. The
// seller-unavailable close is an operator blocking or deleting the shop, so its sentence names
// the platform - the seller did nothing and must not read their own name over it.
it("says the platform closed the shop when an operator blocked it", async () => {
  await renderOrder(
    order({
      status: "Cancelled",
      deliveryStatus: "Ordered",
      cancelledBy: "provider",
      cancelledRefunded: true,
      cancelledCause: "shop_blocked",
    }),
  );
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The platform closed the shop, so this order was cancelled and the buyer was refunded.",
  );
});

it("says the refund is still pending when the shop was closed and the refund has not landed", async () => {
  await renderOrder(
    order({
      status: "Cancelled",
      deliveryStatus: "Ordered",
      cancelledBy: "provider",
      cancelledRefunded: false,
      cancelledCause: "shop_blocked",
    }),
  );
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The platform closed the shop, so this order was cancelled and the refund is still pending.",
  );
});

it("says a newer checkout replaced the order when the buyer paid again", async () => {
  await renderOrder(
    order({
      status: "Cancelled",
      deliveryStatus: "Ordered",
      cancelledBy: "provider",
      cancelledRefunded: true,
      cancelledCause: "session_replaced",
    }),
  );
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "A newer checkout replaced this order, and the buyer was refunded.",
  );
});

it("says the buyer was refunded when the provider cancelled a paid order", async () => {
  // The replaced-session and seller-unavailable writes both carry `refunded: true`: the payment
  // went through and the provider returned it. Claiming the payment never completed here is the
  // false sentence this branch exists to stop.
  await renderOrder(
    order({ status: "Cancelled", deliveryStatus: "Ordered", cancelledBy: "provider", cancelledRefunded: true }),
  );
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The payment provider cancelled this order, and the buyer was refunded.",
  );
  expect(screen.queryByText("The buyer's payment didn't go through, so this order was cancelled.")).toBeNull();
});

it("says the refund is still pending when the provider's refund has not landed", async () => {
  // `refunded: false` on the same writes: the money was taken and the refund did not land, which
  // is neither "the payment didn't go through" nor "the buyer was refunded".
  await renderOrder(
    order({ status: "Cancelled", deliveryStatus: "Ordered", cancelledBy: "provider", cancelledRefunded: false }),
  );
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The payment provider cancelled this order, and the refund is still pending.",
  );
});

// Row 2240: one order, one screen, two impressions of the same fact. The banner above said the
// refund "has not gone through" - which reads as a failure the seller may have to act on - while
// the Payment Status block on the same page said "refund pending" - which reads as in flight.
// The word is the defect, not the fact: both now say pending, and "pending" is true of all three
// shapes `refunded: false` covers (queued, accepted and not settled, and a call that threw).
it("says pending on both lines of the same screen, not failure above and in flight below", async () => {
  await renderOrder(
    order({
      status: "Cancelled",
      deliveryStatus: "Ordered",
      cancelledBy: "provider",
      cancelledRefunded: false,
      cancelledCause: "shop_blocked",
      refundStatus: "pending",
    }),
  );
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The platform closed the shop, so this order was cancelled and the refund is still pending.",
  );
  // The payment block, on the same screen, for the same order.
  expect(screen.getByText(/Cancelled, refund pending/)).toBeTruthy();
  expect(screen.queryByText(/has not gone through/)).toBeNull();
});

it("says nothing about who when the log holds no cancellation at all", async () => {
  // A row whose delivery says Cancelled and whose log has no cancellation-shaped event: a row
  // written before the log recorded one, or one whose events did not replay. It is the only
  // shape that still reaches this page with nothing to say, and the dispute resolution is NOT
  // it: that writes a `dispute_resolved` with outcome "cancelled", which the detail read now
  // counts (`isCancellationEvent`), so those rows name the operator who decided them. A case
  // that pinned silence on that payload would be pinning the defect this cut removes.
  await renderOrder(order({ cancelledBy: null }));
  // The sentence that stays is still there, so the absence below is about the second line.
  expect(screen.getByTestId("status-cancelled")).toBeTruthy();
  expect(screen.queryByTestId("status-cancelled-by")).toBeNull();
});

it("draws neither line on an order that was not cancelled", async () => {
  await renderOrder(order({ deliveryStatus: "Packed", status: "Paid", cancelledBy: null }));
  expect(screen.queryByTestId("status-cancelled")).toBeNull();
  expect(screen.queryByTestId("status-cancelled-by")).toBeNull();
});
