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
  expect(screen.getByText("None recorded on the order")).toBeTruthy();
});

it("says the same thing about an order nothing happened to", async () => {
  await renderHeader(order());
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  // No refund row, because there is no refund: the row appears with the evidence.
  expect(screen.queryByText("Refund:")).toBeNull();
  // The money row stays, and answers for the order rather than vanishing.
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("None recorded on the order")).toBeTruthy();
});

it("names the case when the case is the only evidence the order has", async () => {
  // The shape order #374892 was opened for: no refund status, no figure, no chargeback -
  // and a case on the order that reads refunded. The header used to draw no refund row at
  // all here and call the order "Total Paid", while the panel below it said the refund
  // could not be priced. The word names where the evidence is and claims nothing more.
  await renderHeader(order({ refundCaseStatus: "refunded" }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("Refund issued (case on this order)")).toBeTruthy();
  // The case says nothing about a figure, and the row does not invent one.
  expect(screen.getByText("None recorded on the order")).toBeTruthy();
});

it("says nothing about a case when the case read answered nothing", async () => {
  // A 404 (no case) and a failed case read both arrive as a null field, so the card falls
  // back to the order's own row rather than claiming the case is silent.
  await renderHeader(order());
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText(/case on this order/)).toBeNull();
});

it("does not call an order paid when its money settled without a status", async () => {
  // The shape netRevenueOf already deducts: money moved, the settled marker is set, and
  // nothing wrote the order's status. The card used to print "Total Paid" here while the
  // seller's revenue had the figure taken off, so the two screens answered one question two
  // ways. The row says which figure it is printing, because "Refunded" alone would read as
  // the commitment.
  await renderHeader(order({ refundSettledMinor: 8000 }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
  // The settled figure is evidence, so the row is drawn: a card that prices a figure it
  // refuses to acknowledge is the defect one level down.
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("not recorded on the order")).toBeTruthy();
  expect(screen.getByText("80.00 EGP (settled)")).toBeTruthy();
});
