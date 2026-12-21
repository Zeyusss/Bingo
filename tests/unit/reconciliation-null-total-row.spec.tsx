/**
 * @jest-environment jsdom
 */
// A row whose total never arrived says so on the row, rather than printing a dash nobody can read.
//
// The queue reads the total raw so one row holding no figure cannot take the page down for every
// admin (#2434), and the amount cell keeps its dash because "0.00 EGP" would be a claim about the
// buyer's money. What was missing is the sentence: an operator looking at a dash has nothing to act
// on. It goes on the row, in the shape this page already uses for a figure it could not read.
import { render, screen, cleanup } from "@testing-library/react";

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";
import { DEFAULT_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const TOTAL_LABEL = "Order total not read";
const FIGURES_LABEL = "Refund figures not read";

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 500,
  paymentMethod: "card",
  needsReconciliationAt: new Date().toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundOwedMinor: 0,
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const mount = async (over: Record<string, any>) => {
  getMock.mockResolvedValue({ data: { success: true, orders: [row(over)], total: 1, totalPages: 1 } });
  render(<ReconciliationQueuePage />);
  await screen.findByText("Nour Hassan");
};

it("says the total could not be read, and offers no money action on that row", async () => {
  await mount({ total: null });

  expect(await screen.findByText(TOTAL_LABEL)).toBeTruthy();
  expect(screen.getByText(/total did not arrive with the row/)).toBeTruthy();
  // The row is not one to decide from here: every action on this screen is a money decision, and
  // this screen cannot price the order the decision is about.
  expect(screen.queryByRole("button", { name: "Complete order" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Close as refunded" })).toBeNull();
});

it("does not print on a row whose total is readable", async () => {
  await mount({ total: 500 });

  expect(screen.queryByText(TOTAL_LABEL)).toBeNull();
  // And the completion is there, so this case cannot pass on a screen that never offers anything.
  expect(await screen.findByRole("button", { name: "Complete order" })).toBeTruthy();
});

it("says the larger absence when a row carries both - the refund figures win", async () => {
  // refundSettledMinor did not arrive at all, and the total is null too. The refund-figures line
  // blocks every action; the total line blocks only the ones that price a figure against the order.
  await mount({ total: null, refundSettledMinor: undefined });

  expect(await screen.findByText(FIGURES_LABEL)).toBeTruthy();
  expect(screen.queryByText(TOTAL_LABEL)).toBeNull();
});
