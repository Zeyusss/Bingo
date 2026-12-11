/**
 * @jest-environment jsdom
 */
// The admin order header drew its two refund rows from two order columns, and its own
// verdict from one of them: `paid = status === 'Paid' && !refundStatus`. So an order that
// carries a committed refund figure and no refund status lost the Refund row, lost the
// Refunded row, and flipped its total label to "Total Paid" - a plain paid order with
// nothing refunded, on the surface where an admin decides what to do next. A refund
// recorded through a case leaves exactly that shape (case-decision.ts:936: a decision
// writes no order status at all).
//
// Four shapes, driven at the DOM: refunded with both fields, refunded with money and no
// status, refunded with a status and no money, and an order with no refund at all.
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
  default: { get: (...args: any[]) => getMock(...args), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  // The total differs from the refund so an assertion on "80.00 EGP" cannot pass on the
  // order's own total line instead of the refund row.
  total: 200,
  discountAmount: 0,
  createdAt: "2026-12-11T10:00:00Z",
  items: [],
  ...extra,
});

// The page reads the order, then the case for it. The case read answers 404 here: this
// spec is about the header, and a case panel on the page would add its own words to the
// same screen.
const wire = (orderBody: any) => {
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

const renderHeader = async (orderBody: any) => {
  wire(orderBody);
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
};

it("names both refund facts when the order carries a status and the money", async () => {
  await renderHeader(order({ refundStatus: "refunded", refundedMinor: 8000 }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("80.00 EGP")).toBeTruthy();
});

it("still draws the refund row when the money is on the order and the status is not", async () => {
  // The shape a case decision leaves: a committed figure, no order refund status.
  await renderHeader(order({ refundedMinor: 8000 }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("not recorded on the order")).toBeTruthy();
  expect(screen.getByText("80.00 EGP")).toBeTruthy();
});

it("says no money is recorded when the order carries a status and no figure", async () => {
  await renderHeader(order({ refundStatus: "refunded", refundedMinor: 0 }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("None recorded")).toBeTruthy();
});

it("says the same thing about an order nothing happened to", async () => {
  await renderHeader(order());
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  // No refund row, because there is no refund: the row appears with the evidence.
  expect(screen.queryByText("Refund:")).toBeNull();
  // The money row stays, and answers for the order rather than vanishing.
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("None recorded")).toBeTruthy();
});
