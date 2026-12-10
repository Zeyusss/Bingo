/**
 * @jest-environment jsdom
 */
// Row 1819. The seller orders list printed "Guest" for a buyer whose account no
// longer resolves: `{row.original.user?.name ?? "Guest"}`. The optional chain
// admits the relation can be missing and then supplies a category for it, and
// "guest" is a real thing in a marketplace - a buyer who chose not to have an
// account - so the seller read a kind of buyer where the truth is an absence.
//
// There is no guest checkout in this schema to preserve: `orders.userId` is a
// required column, so every order has a buyer row, and a null `user` in the
// payload means that row did not come back (deleted account, or a projection
// that stopped selecting the name). The honest word is the one the rest of the
// tree uses for a value it does not have: "N/A".
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/orders",
}));

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import OrdersPage from "../../apps/seller-ui/src/app/(routes)/dashboard/orders/page";

const http = axiosInstance as any;

const order = (id: string, user: any) => ({
  id,
  user,
  total: 250,
  status: "Paid",
  deliveryStatus: "Delivered",
  createdAt: "2026-12-09T10:00:00.000Z",
  items: [],
});

beforeEach(() => {
  cleanup();
  http.get.mockReset();
  http.get.mockImplementation((url: string) => {
    if (url.includes("get-seller-orders")) {
      return Promise.resolve({
        data: {
          success: true,
          orders: [
            order("order-aaaaaaaaaaaaaaaa1", { name: "Mona Saleh", avatar: null }),
            // The buyer row that no longer resolves.
            order("order-aaaaaaaaaaaaaaaa2", null),
          ],
          pagination: { page: 1, limit: 10, total: 2, totalPages: 1, hasNext: false, hasPrev: false },
        },
      });
    }
    return Promise.resolve({ data: {} });
  });
});

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <OrdersPage />
    </QueryClientProvider>,
  );
};

describe("the Buyer column", () => {
  it("prints the buyer's name when the account resolves", async () => {
    const { container } = renderPage();

    await screen.findByText("Mona Saleh");
    expect(container.textContent).toContain("Mona Saleh");
  });

  it("shows an absence, not a kind of buyer, when it does not", async () => {
    const { container } = renderPage();

    await screen.findByText("Mona Saleh");
    // Two rows: one name, and one absence.
    expect(container.textContent).not.toContain("Guest");
    expect(screen.getAllByText("N/A").length).toBeGreaterThan(0);
  });
});
