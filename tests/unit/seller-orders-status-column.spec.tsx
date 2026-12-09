/**
 * @jest-environment jsdom
 */
// The Status column of the seller's order list (row 504).
//
// The list printed the stored status token: a checkout whose card payment had
// not arrived showed a pill reading "pending_payment", and one that was given up
// showed "abandoned". The buyer's page called the same two states "Waiting for
// payment" and "Closed without payment". The list is where a seller scans many
// orders at once, so it is where the token was most visible.
//
// This renders the real list with two such rows and looks at the screen. The
// render is the only coverage the column has: the page-level spec for the detail
// screen cannot see it, which is why this file exists.
import React from "react";
import { render, screen, cleanup, within } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));

const row = (id: string, status: string, deliveryStatus: string) => ({
  id,
  status,
  deliveryStatus,
  total: 80,
  createdAt: "2026-12-01T10:00:00Z",
  user: { name: "Nour" },
});

let rows = [
  row("aaaaaa111111222233334444", "pending_payment", "Ordered"),
  row("bbbbbb111111222233334444", "abandoned", "Ordered"),
];
const withRows = (list: any[]) => {
  rows = list;
};

jest.mock("@tanstack/react-query", () => ({
  __esModule: true,
  useQuery: () => ({
    data: {
      orders: rows,
      pagination: { total: 2, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false },
    },
    isLoading: false,
  }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import OrdersTable from "../../apps/seller-ui/src/app/(routes)/dashboard/orders/page";
import { DELIVERY_CLASS } from "@packages/utils/delivery-status";

afterEach(() => {
  cleanup();
  withRows([
    row("aaaaaa111111222233334444", "pending_payment", "Ordered"),
    row("bbbbbb111111222233334444", "abandoned", "Ordered"),
  ]);
});

describe("seller order list status column", () => {
  it("says the checkout is waiting for payment, not the token", () => {
    render(<OrdersTable />);

    // Scoped to the table: the filter dropdown offers the same word, and both
    // appearing is the point - the token appears in neither.
    const table = screen.getByRole("table");
    expect(within(table).getByText("Waiting for payment")).toBeTruthy();
    expect(within(table).queryByText("pending_payment")).toBeNull();
    expect(screen.queryByText("pending_payment")).toBeNull();
  });

  it("says a given-up checkout was closed without payment", () => {
    render(<OrdersTable />);

    const table = screen.getByRole("table");
    expect(within(table).getByText("Closed without payment")).toBeTruthy();
    expect(within(table).queryByText("abandoned")).toBeNull();
    expect(screen.queryByText("abandoned")).toBeNull();
  });
});

// Row 216. The Delivery cell built its own colour chain, and it disagreed with
// the shared map in three arms. This asserts the class the shared map gives,
// rather than a colour name copied out of the page: a spec that repeated the
// page's own literals would agree with the bug.
describe("seller order list delivery column", () => {
  it("takes each delivery state's colour from the shared map", () => {
    withRows([
      row("cccccc111111222233334444", "Paid", "Shipped"),
      row("dddddd111111222233334444", "Paid", "Packed"),
      row("eeeeee111111222233334444", "Paid", "Out for Delivery"),
      row("ffffff111111222233334444", "Paid", "Delivered"),
      row("gggggg111111222233334444", "Cancelled", "Cancelled"),
    ]);
    render(<OrdersTable />);

    const table = screen.getByRole("table");
    const cases: [string, keyof typeof DELIVERY_CLASS][] = [
      ["Shipped", "Shipped"],
      ["Packed", "Packed"],
      ["Out for Delivery", "Out for Delivery"],
      ["Delivered", "Delivered"],
      ["Delivery cancelled", "Cancelled"],
    ];

    for (const [word, status] of cases) {
      const cell = within(table).getByText(word);
      expect(cell.className).toBe(
        `px-2.5 py-0.5 rounded-full text-xs font-semibold ${DELIVERY_CLASS[status]}`,
      );
    }
  });
});
