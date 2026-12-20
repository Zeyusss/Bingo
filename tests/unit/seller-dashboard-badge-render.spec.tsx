/**
 * @jest-environment jsdom
 */
// The badge on the seller's dashboard, rendered.
//
// The service spec pins that the payload carries the fold. This one pins that the badge prints
// it, because a payload field nobody draws is the shape where the defect survives a green suite:
// the widget still had `order.status` in the row and printed it. The rows below carry BOTH - the
// column saying "Paid" and the folded word beside it, which is the pair the defect was measured
// on - so a badge that reads the column cannot pass these cases.
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useRecentOrders: jest.fn(),
}));

jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import { render, screen } from "@testing-library/react";
import RecentOrdersTable from "apps/seller-ui/src/shared/components/dashboard/RecentOrdersTable";
import { useRecentOrders } from "apps/seller-ui/src/hooks/useDashboardData";

const hook = useRecentOrders as unknown as jest.Mock;

const row = (over: Record<string, any> = {}) => ({
  id: "ord-1",
  customerName: "Buyer",
  total: 500,
  // The column never moved on the order this was measured on.
  status: "Paid",
  createdAt: "2026-12-01T10:00:00.000Z",
  items: [],
  ...over,
});

const renderRows = (rows: any[]) => {
  hook.mockReturnValue({ data: rows, isLoading: false, error: null, refetch: jest.fn() });
  return render(<RecentOrdersTable />);
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("prints the folded word, not the column's, when the two disagree", () => {
  renderRows([
    row({
      statusLabel: "Cancelled",
      orderHeadline: {
        label: "Cancelled",
        sentence: "This order was cancelled.",
        buyerUpdate: false,
      },
    }),
  ]);

  // The row is drawn twice - the table and the card list - so the word appears twice.
  expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
  // And the column's word is nowhere on the screen.
  expect(screen.queryByText("Paid")).toBeNull();
});

it("prints Unknown on a row the fold could not read, not the column and not the sentence", () => {
  renderRows([
    row({
      statusLabel: "Unknown",
      orderHeadline: {
        label: "We cannot show this order's status.",
        sentence: "This order was placed before we started keeping its history, so we cannot show its progress on this page.",
        buyerUpdate: false,
      },
    }),
  ]);

  expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
  // The long label is not the chip's word, and neither is the column's.
  expect(screen.queryByText("Paid")).toBeNull();
  expect(screen.queryByText(/We cannot show this order's status/)).toBeNull();
});

it("prints Unknown when the payload carries no word at all", () => {
  // A response built by a service that has not been redeployed, or a cached body: the widget has
  // no folded word to print, and the column is still not the answer it falls back to.
  renderRows([row({ statusLabel: undefined, orderHeadline: undefined })]);

  expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
});
