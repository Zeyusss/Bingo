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

it("says the payment did not go through when the provider cancelled it", async () => {
  // The shape Stripe's own cancellation leaves: an `order_closed` written with actorType
  // "provider" that sets the status to Cancelled, so the page draws its cancelled block with no
  // `cancelled` event in the log. The seller needs to know the shop did not cancel it and there
  // is nothing for them to do, which the generic sentence does not say.
  await renderOrder(order({ status: "Cancelled", deliveryStatus: "Ordered", cancelledBy: "provider" }));
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(
    "The payment didn't go through, so this order was cancelled.",
  );
  expect(screen.queryByText("This order was cancelled.")).toBeNull();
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
