/**
 * @jest-environment jsdom
 */
// The payments list printed "Guest" for a buyer whose account no longer
// resolves: `{row.original.user?.name || 'Guest'}`. Same word, same absence
// rendered as a category as the orders list (1819), on a third screen.
//
// There is no guest checkout in this schema: `orders.userId` is a required
// column (prisma/schema.prisma:530), so every order has a buyer row and a
// missing `user` in this payload is a row that did not come back. "N/A" is what
// the rest of the tree says for a value it does not have.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import PaymentsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";

const http = axiosInstance as any;

const payment = (id: string, user: any) => ({
  id,
  user,
  total: 250,
  status: "Paid",
  deliveryStatus: "Delivered",
  createdAt: "2026-12-09T10:00:00.000Z",
  sellerEarning: 225,
  platformFee: 25,
  items: [],
});

beforeEach(() => {
  cleanup();
  http.get.mockReset();
  http.get.mockImplementation((url: string) => {
    if (url.includes("get-seller-payments")) {
      return Promise.resolve({
        data: {
          success: true,
          payments: [
            payment("order-aaaaaaaaaaaaaaaa1", { name: "Mona Saleh", avatar: null }),
            // The buyer row that no longer resolves.
            payment("order-aaaaaaaaaaaaaaaa2", null),
          ],
          summary: { totalRevenue: 500, platformFees: 50, sellerEarnings: 450, refundsTotal: 0 },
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
      <PaymentsPage />
    </QueryClientProvider>,
  );
};

describe("the Buyer column on the payments list", () => {
  it("prints the buyer's name when the account resolves", async () => {
    renderPage();

    await screen.findByText("Mona Saleh");
  });

  it("shows an absence, not a kind of buyer, when it does not", async () => {
    const { container } = renderPage();

    await screen.findByText("Mona Saleh");
    expect(container.textContent).not.toContain("Guest");
    expect(screen.getAllByText("N/A").length).toBeGreaterThan(0);
  });
});
