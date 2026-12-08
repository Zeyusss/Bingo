/**
 * @jest-environment jsdom
 */
// One order, one short id, on every seller screen that shows it.
//
// Row 514, the case half. The orders list and the payments list printed the last
// six characters of an order id in upper case; the order page those rows link to
// printed the same six characters in lower case. So a seller reading `#FF0011` in
// a list and opening it found `Order #ff0011` at the top of the page, and had to
// decide for themselves that the two were the same order.
//
// All three now read the id through one helper. This drives the real pages and
// compares what they print, so the screens cannot drift apart again without this
// going red.
//
// What this does not settle: whether six characters is enough of an id to show.
// Two orders can share those six characters once a seller has thousands of them,
// and that answer is a display id of the owner's choosing, not a case change.
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "64b7f0f0aabbccddeeff0011" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null, toString: () => "" }),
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
jest.mock("@packages/utils/currency", () => ({
  formatEgp: (value: number) => `${value} EGP`,
}));

let mockQueryData: any = null;
jest.mock("@tanstack/react-query", () => ({
  __esModule: true,
  useQuery: () => ({ data: mockQueryData, isLoading: false }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

const sellerGetMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => sellerGetMock(...args), put: jest.fn() },
}));

import OrdersTable from "../../apps/seller-ui/src/app/(routes)/dashboard/orders/page";
import PaymentsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";
import SellerOrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

const ORDER_ID = "64b7f0f0aabbccddeeff0011";
const SHORT_ID = "FF0011";

const row = {
  id: ORDER_ID,
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 200,
  discountAmount: 0,
  paymentMethod: "Credit Card",
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  user: { name: "Nour" },
};

const pagination = {
  total: 1,
  page: 1,
  limit: 10,
  totalPages: 1,
  hasNext: false,
  hasPrev: false,
};

afterEach(() => {
  cleanup();
  sellerGetMock.mockReset();
  mockQueryData = null;
});

it("prints the same short id in the orders list and on the order page", async () => {
  mockQueryData = { orders: [row], pagination };
  render(<OrdersTable />);
  const listId = within(screen.getByRole("table")).getByText(`#${SHORT_ID}`).textContent;
  cleanup();

  sellerGetMock.mockResolvedValue({ data: { order: row } });
  render(<SellerOrderPage />);

  await waitFor(() => expect(screen.getByText(`Order #${SHORT_ID}`)).toBeTruthy());
  expect(listId).toBe(`#${SHORT_ID}`);
});

it("prints the same short id in the payments list", () => {
  mockQueryData = {
    payments: [row],
    pagination,
    summary: {
      totalRevenue: 200,
      grossRevenue: 200,
      refundsTotal: 0,
      totalPayments: 1,
      platformFeeTotal: 0,
      sellerEarnings: 200,
      unrecordedFeePayments: 0,
      atRiskTotal: 0,
      owedTotal: 0,
    },
  };

  render(<PaymentsPage />);

  expect(within(screen.getByRole("table")).getByText(`#${SHORT_ID}`)).toBeTruthy();
});
