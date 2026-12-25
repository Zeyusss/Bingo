/** @jest-environment jsdom */
// The admin's half of the same read, and it is a case rather than a sentence in a pull request
// body: the cut changes two pages, and the seller's case alone holds neither of the admin's two
// lines. Here the fold's ending takes away the reverse control - "Reverse one step" is the control
// this page offers for a parcel, and a cancelled order offers none - and draws the sentence that
// says which of the two facts the stepper below is drawing.
//
// Same two directions as the seller's case, and the pair reads as a pair: the fold ended plus a
// parcel step gives no control and the sentence; the same row with `wasCancelled: false` gives the
// control and nothing drawn.
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));
jest.mock("../../apps/admin-ui/src/utils/adminStepUp", () => ({
  useAdminStepUp: () => ({ ensure: jest.fn(async () => true), modal: null }),
  withStepUp: (_ensure: any, run: any) => run(),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const orderWith = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Shipped",
  total: 300,
  discountAmount: 0,
  refundedMinor: 0,
  refundSettledMinor: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const renderPage = async (orderBody: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: orderBody } });
  });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
};

it("takes the reverse control away when the log ended the order and the column still shows a parcel step", async () => {
  await renderPage(orderWith({ state: { wasCancelled: true } }));

  // The route refuses every change to an order its log ended, so no control may be offered.
  expect(screen.queryByRole("button", { name: /Reverse one step/ })).toBeNull();
  const sentence = screen.getByTestId("ended-parcel-position");
  expect(sentence.textContent).toContain("This order ended, and the parcel had already moved.");
  expect(sentence.textContent).toContain("The position below is where the parcel got to.");
});

it("says nothing when the log ended the order and the column says Cancelled, because no parcel moved", async () => {
  // The sentence's second term: the ending alone is not enough. A row the fold ended whose column
  // also reads Cancelled has no parcel step, so the stepper below shows no position and the
  // sentence would claim a movement that never happened - the same defect it exists to prevent,
  // pointing the other way.
  await renderPage(orderWith({ state: { wasCancelled: true }, deliveryStatus: "Cancelled" }));

  expect(screen.queryByRole("button", { name: /Reverse one step/ })).toBeNull();
  expect(screen.queryByTestId("ended-parcel-position")).toBeNull();
});

it("keeps the reverse control and says nothing when the log has not ended the order", async () => {
  await renderPage(orderWith({ state: { wasCancelled: false } }));

  expect(screen.getByRole("button", { name: /Reverse one step/ })).toBeTruthy();
  expect(screen.queryByTestId("ended-parcel-position")).toBeNull();
});
