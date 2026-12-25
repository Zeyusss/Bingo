/** @jest-environment jsdom */
// #2739 moved the ship and reverse-step routes onto the log's `wasCancelled`. The screens were not
// moved with them: this page computed whether the order can move from `order.status` and the
// delivery column alone, so a row whose log recorded a cancel and whose column was rewritten after
// it - `dispute_resolved` with resolution `delivered` produces exactly that - still offered the
// seller a control the route refuses on every use.
//
// The two facts disagree on one screen by design: the order ended, and the parcel had already
// moved. The stepper keeps drawing the parcel's position, because the fold declines the parcel
// question on a row its log ended, so the page has to say which of the two the reader is looking
// at. The cases below are each other's control: the fold's ending takes the control away and draws
// the sentence; the same row without it keeps the control and draws nothing.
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

const row = (extra: any = {}) => ({
  id: "order-1",
  status: "Paid",
  deliveryStatus: "Shipped",
  total: 450,
  paymentMethod: "card",
  cancelledBy: null,
  cancelledCause: null,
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

it("takes the control away when the log ended the order and the column still shows a parcel step", async () => {
  await renderOrder(row({ state: { wasCancelled: true } }));

  // The route refuses every change to an order its log ended, so the control must not be offered.
  expect(screen.queryByText(/Update Delivery Status/)).toBeNull();
  // And the reader is told which of the two facts the stepper is drawing.
  const sentence = screen.getByTestId("ended-parcel-position");
  expect(sentence.textContent).toContain("This order ended, and the parcel had already moved.");
  expect(sentence.textContent).toContain("The position below is where the parcel got to.");
});

it("says nothing when the log ended the order and the column says Cancelled, because no parcel moved", async () => {
  // The same second term as the admin's page, and it needs its own case on each: a row the fold
  // ended whose column also reads Cancelled has no step, so the sentence would claim a movement
  // that never happened over a stepper showing no position.
  await renderOrder(row({ state: { wasCancelled: true }, deliveryStatus: "Cancelled" }));

  expect(screen.queryByText(/Update Delivery Status/)).toBeNull();
  expect(screen.queryByTestId("ended-parcel-position")).toBeNull();
});

it("keeps the control and says nothing when the log has not ended the order", async () => {
  await renderOrder(row({ state: { wasCancelled: false } }));

  expect(screen.getByText(/Update Delivery Status/)).toBeTruthy();
  expect(screen.queryByTestId("ended-parcel-position")).toBeNull();
});
