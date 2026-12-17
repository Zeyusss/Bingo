/**
 * @jest-environment jsdom
 */
// A refund figure that never arrived must not read as a refund of nothing.
//
// rowMoney classified a row from `Number(row.refundSettledMinor ?? 0)` and `Number(row.refundedMinor ?? 0)`,
// so a response that carried neither column looked exactly like a clean order - and "none" is the
// arm that offers the completion. An admin could close an order on a figure nothing had sent.
//
// The queue selects both columns, so a row the server sent carries them, with null for "no refund".
// Absent therefore means the response did not carry it, and that is what these cases drive.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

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

const UNKNOWN_LABEL = "Refund figures not read";

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 500,
  paymentMethod: "card",
  needsReconciliationAt: new Date().toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const serve = (over: Record<string, any>) => {
  getMock.mockResolvedValue({ data: { success: true, orders: [row(over)], total: 1, totalPages: 1 } });
};

const mount = async (over: Record<string, any>) => {
  serve(over);
  render(<ReconciliationQueuePage />);
  // The row is what to wait for; the heading renders before the read lands.
  await screen.findByText("Nour Hassan");
};

// Property: with no figure and nothing on the row saying a refund exists, the screen says it could
// not read the figures and offers neither action.
// Drives, one per field: restoring the `?? 0` default reds both arms, because the row then
// classifies as "none" and the completion comes back.
it("withholds both actions when the settled figure did not arrive", async () => {
  // refundedMinor arrived as 0; refundSettledMinor did not arrive at all.
  await mount({ refundedMinor: 0 });

  expect(await screen.findByText(UNKNOWN_LABEL)).toBeTruthy();
  expect(screen.getByText(/did not arrive with the row/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Complete order" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Close as refunded" })).toBeNull();
});

it("withholds both actions when the committed figure did not arrive", async () => {
  // refundSettledMinor arrived as 0; refundedMinor did not arrive at all.
  await mount({ refundSettledMinor: 0 });

  expect(await screen.findByText(UNKNOWN_LABEL)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Complete order" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Close as refunded" })).toBeNull();
});

// Property: the absence only changes the arm it could make wrong. A decided status already
// withholds the completion and says the amount is not recorded, which is a truer answer than "the
// figures did not arrive", so it keeps it.
// Drive: testing the absence first reds this case.
it("keeps the row's own answer when its status already says a refund is on record", async () => {
  await mount({ refundStatus: "refunded" });

  expect(await screen.findByText("Refund on record")).toBeTruthy();
  expect(screen.queryByText(UNKNOWN_LABEL)).toBeNull();
  expect(screen.queryByRole("button", { name: "Complete order" })).toBeNull();
});

// The other side of the same switch, so neither case can pass on a screen that never offers
// anything: a row that carries both figures as null is a clean order, and it keeps its completion.
it("still offers the completion on a row that carried both figures as null", async () => {
  await mount({ refundedMinor: null, refundSettledMinor: null });

  await waitFor(() => expect(screen.getByRole("button", { name: "Complete order" })).toBeTruthy());
  expect(screen.queryByText(UNKNOWN_LABEL)).toBeNull();
});
