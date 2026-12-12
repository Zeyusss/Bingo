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

import { REFUND_STATES, refundLabelFor } from "@packages/utils/refund-copy";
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
  // A commitment with nothing settled says so: the figure alone would claim 80.00 came back.
  expect(screen.getByText("80.00 EGP committed, nothing settled")).toBeTruthy();
});

it("still draws the refund row when the money is on the order and the status is not", async () => {
  // The shape a case decision leaves: a committed figure, no order refund status.
  await renderHeader(order({ refundedMinor: 8000 }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  // The order records the money and not the state word, so the row says which of the two is
  // missing rather than calling the whole record absent.
  expect(screen.getByText("state not recorded")).toBeTruthy();
  expect(screen.getByText("80.00 EGP committed, nothing settled")).toBeTruthy();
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

it("does not call an order paid when money moved with no amount recorded", async () => {
  // The stamp orders.ts writes when money moved and the row cannot say how much. netRevenueOf
  // counts that order as no revenue at all, so the card's own verdict has to read it or the
  // two answer one question two ways - the shape the settled marker already fixed.
  await renderHeader(order({ refundUnattributedAt: "2026-12-10T09:00:00Z" }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
  expect(screen.getByText("Refund:")).toBeTruthy();
  expect(screen.getByText("state not recorded")).toBeTruthy();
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

it("draws no refund row when the case decided nothing was refunded", async () => {
  // case-decision.ts:1645 initialises a case's refund status to the literal "none" and
  // :1975 writes it on every decision, so this is the shape of a case that refused the
  // claim - and it is reachable, pinned in case-decision.spec.ts. A row for it told an admin
  // a refund had happened on an order where nothing came back, and took "Total Paid" off a
  // card whose order had nothing refunded on it.
  await renderHeader(order({ refundCaseStatus: "none" }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Refund:")).toBeNull();
  expect(screen.queryByText(/case on this order/)).toBeNull();
});

// The guard is pinned against the vocabulary, not against one example. Two cases above say
// "refunded" draws and "none" and an invented token do not; neither would notice a guard that
// accepted only "refunded", which is the shape that reopens this defect quietly - a case
// decided "manual_pending" (case-decision.ts:1742, the hand-refund decision) is the most
// likely real case state there is. Every state in the list drives the row.
it.each([...REFUND_STATES])("draws the case's row for the real state %s", async (state) => {
  await renderHeader(order({ refundCaseStatus: state }));
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
  expect(screen.getByText(`${refundLabelFor(state)} (case on this order)`)).toBeTruthy();
});

it("draws no refund row for a case state nobody has written copy for", async () => {
  // The read filters to the refund vocabulary, and this is the second guard: a token added
  // to the case writer without anyone adding it here must not be able to draw a row or move
  // the label, because a row reading an unknown word is a claim about money this card cannot
  // make. The card says nothing rather than printing the raw token.
  await renderHeader(order({ refundCaseStatus: "escalated_to_bank" }));
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Refund:")).toBeNull();
  expect(screen.queryByText(/case on this order/)).toBeNull();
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
  expect(screen.getByText("state not recorded")).toBeTruthy();
  expect(screen.getByText("80.00 EGP (settled)")).toBeTruthy();
});
