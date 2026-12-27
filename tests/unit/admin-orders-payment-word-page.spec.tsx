/**
 * @jest-environment jsdom
 */
// The payment column is wired to the word the server sends, not only to the row's status.
//
// The server spec proves the word is chosen (tests/unit/admin-orders-payment-word.spec.ts) and
// this one proves the page prints it: a page that kept printing `order.status` would leave the
// refunded order reading "Paid" on the only screen the row was filed about, and every unit case
// on the handler would still pass.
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
  user: { name: "Buyer" },
  shop: { name: "Shop" },
  ...extra,
});

const REFUNDED = row("6512a1b2c3d4e5f607182911", { paymentWord: "Refund issued" });
const PAID = row("6512a1b2c3d4e5f607182912", { paymentWord: "Paid" });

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

it("prints the refund word the server sent instead of the row's Paid status", async () => {
  getMock.mockResolvedValue({
    data: { orders: [REFUNDED, PAID], currentPage: 1, totalPages: 1, total: 2 },
  });

  renderPage();

  await screen.findByText("Refund issued");
  // One "Paid" pill on the page, and it is the paid order's: the refunded row must not print the
  // column's word as well, or the list says both things about one order. The status filter's own
  // <option> is not a pill, so the selector is the pill's tag.
  const paidPills = screen.getAllByText("Paid", { selector: "span" });
  expect(paidPills).toHaveLength(1);

  // The colour follows the word: "Paid" stays the column's green, and the refund word is not
  // painted with it - a green "Refund issued" reads as a paid row at a glance, which is the
  // defect the word was added to fix.
  expect(String(paidPills[0].className).split(/\s+/)).toContain("bg-green-100");
  expect(String(screen.getByText("Refund issued").className).split(/\s+/)).toContain("bg-amber-100");
});

it("falls back to the status for a row that carries no word", async () => {
  // A payload from a build before this field existed still renders the column rather than an
  // empty pill: the fallback is the status, which is what the page printed before.
  getMock.mockResolvedValue({
    data: { orders: [row("6512a1b2c3d4e5f607182913", {})], currentPage: 1, totalPages: 1, total: 1 },
  });

  renderPage();

  await screen.findByText("Paid");
});
