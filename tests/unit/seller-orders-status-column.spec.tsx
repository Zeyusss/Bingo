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

const rows = [
  {
    id: "aaaaaa111111222233334444",
    status: "pending_payment",
    deliveryStatus: "Ordered",
    total: 80,
    createdAt: "2026-12-01T10:00:00Z",
    user: { name: "Nour" },
  },
  {
    id: "bbbbbb111111222233334444",
    status: "abandoned",
    deliveryStatus: "Ordered",
    total: 80,
    createdAt: "2026-12-01T10:00:00Z",
    user: { name: "Guest" },
  },
];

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

afterEach(cleanup);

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
