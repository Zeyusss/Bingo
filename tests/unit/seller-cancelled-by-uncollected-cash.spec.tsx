/** @jest-environment jsdom */
// The seller's cancelled line had arms for buyer, admin, system and provider. #1545 added the
// first writer of the `seller` actor: a delivered cash order whose cash never came, closed by the
// seller or an operator, with `cause: "cod_uncollected"` on the event. Neither the actor nor the
// cause had words, so the seller's own screen said "This order was cancelled." - the one surface
// that could say who closed it and why, unable to say either.
//
// Rendered at the DOM for the seller's own close, and called directly for the operator's, because
// the page has no admin audience.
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
import { sellerCancelledByLine } from "@packages/utils/order-state";

const order = (extra: any = {}) => ({
  id: "order-1",
  status: "Cancelled",
  deliveryStatus: "Delivered",
  total: 450,
  paymentMethod: "cod",
  cancelledBy: "seller",
  cancelledCause: "cod_uncollected",
  cancelledRefunded: null,
  createdAt: "2026-12-08T10:00:00.000Z",
  items: [],
  shippingAddress: { name: "Buyer", street: "1 Road", city: "Cairo", zip: "1", country: "EG" },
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

const SELLER_SENTENCE =
  "You closed this order because the cash was never collected. The parcel was delivered, and nothing was charged.";

it("says who closed it, why, and what the money is, when the seller closed an uncollected cash order", async () => {
  await renderOrder(order());
  expect(screen.getByTestId("status-cancelled-by").textContent).toBe(SELLER_SENTENCE);
  // The consequence line is unchanged and still follows the reason.
  expect(screen.getByTestId("status-cancelled").textContent).toContain(
    "Nothing on this screen can put it back",
  );
});

it("says the platform closed it when an operator did, over the same cause", () => {
  expect(sellerCancelledByLine("admin", null, "cod_uncollected")).toBe(
    "The platform closed this order because the cash was never collected. The parcel was delivered, and nothing was charged.",
  );
});

it("keeps the generic sentence for an actor or a cause it has no words for", () => {
  // A seller close with no cause on the event is not this shape, and the sentence that would
  // describe the cash must not be guessed at.
  expect(sellerCancelledByLine("seller", null, null)).toBe("This order was cancelled.");
  // The actor's other arms are untouched by the new case.
  expect(sellerCancelledByLine("system", null, null)).toBe("The platform cancelled this order.");
  expect(sellerCancelledByLine("buyer", null, "cod_uncollected")).toBe(
    "The buyer cancelled this order.",
  );
});
