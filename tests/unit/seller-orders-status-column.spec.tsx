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

afterEach(() => {
  cleanup();
  withRows([
    row("aaaaaa111111222233334444", "pending_payment", "Ordered"),
    row("bbbbbb111111222233334444", "abandoned", "Ordered"),
  ]);
});

// The two columns this file was written for - the payment record pill and the delivery
// badge - were removed with the cut that made the seller's list print one answer per order:
// the headline already carries both facts with the precedence the fold decides, so the row
// printed three answers for one order. The cases below pin the removal, and the pin is the
// row rather than the header list: a header can be absent while a stray cell still prints the
// word, which is the shape this row keeps producing.
describe("seller order list reads one answer per order", () => {
  const disputedShipped = {
    ...row("aaaaaa111111222233334444", "Paid", "Shipped"),
    orderHeadline: { label: "Payment disputed", sentence: "", buyerUpdate: false },
  };

  it("prints the headline and no second word for the money or the delivery", () => {
    withRows([disputedShipped]);
    render(<OrdersTable />);

    const table = screen.getByRole("table");
    const cell = within(table).getByTestId("order-headline");
    expect(within(cell).getByText("Payment disputed")).toBeTruthy();
    // The money word the payment record column printed for this row, and the delivery word
    // the delivery column printed for it, are both absent from the row now.
    expect(within(table).queryByText("Paid")).toBeNull();
    expect(within(table).queryByText("Shipped")).toBeNull();
  });

  it("has no payment record and no delivery column", () => {
    withRows([disputedShipped]);
    render(<OrdersTable />);

    const table = screen.getByRole("table");
    expect(within(table).queryByRole("columnheader", { name: "Payment record" })).toBeNull();
    expect(within(table).queryByRole("columnheader", { name: "Delivery" })).toBeNull();
    // The headline's own header stays, so the assertion above is not passing on an empty table.
    expect(within(table).getByRole("columnheader", { name: "Order status" })).toBeTruthy();
  });

  it("keeps the raw tokens out of the table", () => {
    withRows([row("bbbbbb111111222233334444", "abandoned", "Ordered")]);
    render(<OrdersTable />);

    const table = screen.getByRole("table");
    expect(within(table).queryByText("abandoned")).toBeNull();
    expect(within(table).queryByText("pending_payment")).toBeNull();
  });
});
