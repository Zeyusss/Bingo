/**
 * @jest-environment jsdom
 */
// The list cell prints the order's headline, and nothing of its own.
//
// This file used to pin the opposite: the list derived its word from the fold through
// refundWordsFor, and the page printed the fold's sentence, so one order could read two ways.
// The list now prints the headline the server sends - the same reader the order's own page
// uses - so the pin moved to what the cell reads. The row below carries a headline that says
// one thing and a status column that says another, and the cell must print the headline: a
// cell that went back to deriving from `status` prints the column's word, and a row with no
// headline at all prints the shared "cannot show this order's status" answer rather than
// inventing one from the column.
jest.mock("@tanstack/react-query", () => ({ useQuery: jest.fn() }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));

import { render, screen, cleanup } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import OrdersTable from "../../apps/user-ui/src/shared/components/tables/orders-table";
import { refundLabelFor } from "@packages/utils/refund-copy";
import { ORDER_HEADLINE_UNAVAILABLE } from "@packages/utils/order-headline";
import { MISSING_FIGURE, UNREADABLE_FIGURE } from "@packages/utils/readable-amount";

const useQueryMock = useQuery as unknown as jest.Mock;

const row = (over: Record<string, any> = {}) => ({
  id: "o-unverified-fold",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  createdAt: "2026-12-01T10:00:00Z",
  // The column says the refund is still pending. The log says the provider could not be
  // read. The buyer must read the log.
  refundStatus: "pending",
  // What the server sends: the headline, folded from the log, and the same answer the
  // order's own page prints for this row.
  orderHeadline: {
    label: "Checking your refund",
    sentence: "We are checking with the payment provider.",
    buyerUpdate: false,
  },
  state: {
    status: "Paid",
    deliveryStatus: "Ordered",
    moneyState: "refund_unverified",
    headline: "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 0,
    unknownKinds: [],
  },
  ...over,
});

afterEach(cleanup);

it("prints the payload's headline on a row whose column says otherwise", () => {
  useQueryMock.mockReturnValue({ data: [row()], isLoading: false });

  render(<OrdersTable enabled />);

  // The headline's label and sentence, not the status column's word: a cell that derives its
  // own word from `status` prints "Paid" here, which is the contradiction this closes.
  expect(screen.getAllByText("Checking your refund").length).toBeGreaterThan(0);
  expect(screen.getAllByText("We are checking with the payment provider.").length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
  expect(screen.queryByText(refundLabelFor("pending"))).toBeNull();
});

it("prints a total it cannot price as the sentence, not as 309 digits", () => {
  // The figure, not a missing one: `1e308` is a readable double the formatter would print in full,
  // and a case written against an absent total would pass on the broken tree.
  useQueryMock.mockReturnValue({ data: [row({ total: 1e308 })], isLoading: false });

  render(<OrdersTable enabled />);

  // Both displays, the phone card and the desktop cell: the desktop column is where the
  // digits were widest, so a case that only saw the card would pass on a half-fixed table.
  expect(screen.getAllByText(UNREADABLE_FIGURE).length).toBe(2);
  // Nothing of the 309 digits reached the screen - separators stripped first, because the
  // formatter writes 100,000,000,... and a bare \d{30,} never matches a grouped figure.
  expect((document.body.textContent || "").replace(/[,\s]/g, "")).not.toMatch(/\d{30,}/);
});

it("still prints a large total it can price, because the guard is on the figure not its size", () => {
  useQueryMock.mockReturnValue({ data: [row({ total: 1_000_000 })], isLoading: false });

  render(<OrdersTable enabled />);

  expect(screen.getAllByText("1,000,000.00 EGP").length).toBeGreaterThan(0);
  expect(screen.queryByText(UNREADABLE_FIGURE)).toBeNull();
});

it("still prints a genuine zero as a figure, because zero is not an absent total", () => {
  // The same boundary at the table: a priced order that cost nothing reads 0.00 EGP, not the dash.
  useQueryMock.mockReturnValue({ data: [row({ total: 0 })], isLoading: false });

  render(<OrdersTable enabled />);

  // Both displays, so the mutation that reads 0 as absent reds here rather than in one layout.
  expect(screen.getAllByText("0.00 EGP").length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText(MISSING_FIGURE)).toBeNull();
});

it("answers a row with no headline the way the page does, instead of inventing one", () => {
  // A row the server could not classify carries no headline. The list must not fall back to
  // the status column: that is the second answer this change removes.
  const { orderHeadline, ...withoutHeadline } = row();
  useQueryMock.mockReturnValue({ data: [withoutHeadline], isLoading: false });

  render(<OrdersTable enabled />);

  expect(screen.getAllByText(ORDER_HEADLINE_UNAVAILABLE.label).length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
});
