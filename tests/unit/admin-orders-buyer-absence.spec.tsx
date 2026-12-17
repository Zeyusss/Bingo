/**
 * @jest-environment jsdom
 */
// Row 2871: the admin order list's Buyer cell said "Guest" for a buyer that did not resolve.
//
// `orders.userId` is a required column (prisma/schema.prisma, `userId String @db.ObjectId`), so
// there is no guest checkout for the word to mean. Two rows carry it in the same table - one whose
// relation did not load and one whose account is gone, with the id still on the row - and both
// printed the same category, which is a claim about the buyer where the honest answer is that the
// value is missing. The seller's list already says "N/A" for that row with the reasoning beside it
// (row 1819); this pins the admin screen to the same word.
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import OrdersPage from "../../apps/admin-ui/src/app/dashboard/orders/page";

const row = (id: string, extra: Record<string, any>) => ({
  id,
  status: "Paid",
  total: 1000,
  createdAt: "2026-12-01T10:00:00.000Z",
  shop: { name: "Shop" },
  paymentWord: "Paid",
  ...extra,
});

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <OrdersPage />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("says the buyer is not recorded instead of calling a missing row a guest", async () => {
  getMock.mockResolvedValue({
    data: {
      orders: [
        // A row whose relation did not load, and one whose account is gone: the id is still on the
        // row, the user is not. Both are absences and both used to read "Guest".
        row("6512a1b2c3d4e5f607182911", { user: null, userId: null }),
        row("6512a1b2c3d4e5f607182912", { user: null, userId: "u_deleted_0001" }),
        // And one that did resolve, so the case cannot pass by printing "N/A" everywhere.
        row("6512a1b2c3d4e5f607182913", { user: { name: "Nour Hassan" }, userId: "u_1" }),
      ],
      currentPage: 1,
      totalPages: 1,
      total: 3,
    },
  });

  renderPage();

  await screen.findByText("Nour Hassan");
  expect(screen.getAllByText("N/A")).toHaveLength(2);
  expect(screen.queryByText("Guest")).toBeNull();
});
