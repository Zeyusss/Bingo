/**
 * @jest-environment jsdom
 */
// The badge on the admin dashboard, rendered.
//
// The service spec pins that the payload carries the fold. This one pins that the badge prints it,
// because a payload field nobody draws is the shape where the defect survives a green suite: the
// widget still had `order.status` in the row and printed it. The rows below carry BOTH - the column
// saying "Paid" and the folded word beside it, the pair the defect was measured on - so a badge
// that reads the column cannot pass these cases.
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

jest.mock("apps/admin-ui/src/hooks/useDashboardData", () => ({
  useRecentOrders: jest.fn(),
}));

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import { render, screen, cleanup } from "@testing-library/react";
import RecentOrdersTable from "../../apps/admin-ui/src/app/dashboard/components/RecentOrdersTable";
import { useRecentOrders } from "../../apps/admin-ui/src/hooks/useDashboardData";

const hook = useRecentOrders as unknown as jest.Mock;

const row = (over: Record<string, any> = {}) => ({
  id: "ord-1",
  orderNumber: "ORD-000001",
  total: 500,
  // The column never moved on the order this was measured on.
  status: "Paid",
  createdAt: "2026-12-01T10:00:00.000Z",
  items: [],
  user: { name: "Buyer" },
  ...over,
});

const renderRows = (rows: any[]) => {
  // The widget reads `data.orders`, the shape the route answers with.
  hook.mockReturnValue({ data: { orders: rows }, isLoading: false, error: null, refetch: jest.fn() });
  return render(<RecentOrdersTable />);
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the folded word, not the column's, when the two disagree", () => {
  renderRows([row({ statusLabel: "Cancelled", orderHeadline: { label: "Cancelled" } })]);

  // Both the desktop row and the narrow card print it, so there are two chips.
  const chips = screen.getAllByText("Cancelled");
  expect(chips.length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
});

it("prints Unknown, never the column, when the fold could not answer", () => {
  // An older server, or the fold's unavailable pair: no one-word label travelled.
  renderRows([row({ statusLabel: "Unknown" })]);

  expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
});

it("does not fall back to the column when the payload carries no label at all", () => {
  renderRows([row()]);

  expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
  expect(screen.queryByText("Paid")).toBeNull();
});
