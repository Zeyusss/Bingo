/**
 * @jest-environment jsdom
 */
// The count has to survive the trip from the route to the screen.
//
// The route answers `skipped` and `skippedOrderIds` for a page it could not fully render, and the
// screen has to print them. Asserting only one end leaves the other free: a route that answers the
// field with a page that ignores it is the silent short page the queue exists to stop being, and a
// page that reads a field the route no longer sends is a line that never renders. So this drives the
// real handler, hands its body to the real page, and asserts on the rendered text.
//
// Three separate claims, because they fail separately:
//   1. a page with one unrenderable row and one workable row prints the count and the id;
//   2. a page whose every row was skipped says so, instead of "Nothing is waiting for a decision",
//      which is a false all-clear while `total` is non-zero;
//   3. dropping the field from the route, or the line from the page, reds this case.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // `aggregateRaw` is the page's figure read: the route calls it for the ids it listed, and a
    // double without it throws where the real client answers, which reads as a route failure.
    orders: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
  },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {
    couponCode = "";
    orderId = "";
    reason = "cap";
  },
}));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import { render, screen, cleanup, waitFor } from "@testing-library/react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import prisma from "@packages/libs/prisma";
import { getReconciliationQueue } from "../../apps/order-service/src/controllers/order";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const db = prisma as any;
const http = axiosInstance as any;

const stamped = (id: string, buyer: { id: string; name: string } | null, day: number) => ({
  id,
  status: "Paid",
  total: 500,
  paymentMethod: "card",
  refundStatus: null,
  refundedMinor: 0,
  refundSettledMinor: 0,
  needsReconciliationAt: new Date(`2026-12-${String(day).padStart(2, "0")}T10:00:00Z`),
  reconciliationReason: "provider_timeout",
  reconciliationKind: "capture",
  createdAt: new Date(`2026-12-${String(day - 1).padStart(2, "0")}T10:00:00Z`),
  user: buyer,
  shop: { id: "shop-1", name: "Shop" },
});

// The route's own body, not a hand-built one: this is the half a mock would paper over.
const bodyFromRoute = async (rows: any[], total: number) => {
  db.orders.findMany.mockResolvedValue(rows);
  db.orders.count.mockResolvedValue(total);
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  const next = jest.fn();
  await getReconciliationQueue(
    { query: { page: "1", limit: "20" }, user: { id: "admin-1", role: "admin" } } as any,
    res,
    next
  );
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0];
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the route's skipped count and the ids on the page it belongs to", async () => {
  const body = await bodyFromRoute(
    [stamped("order-1", null, 10), stamped("order-2", { id: "buyer-1", name: "Buyer" }, 11)],
    2
  );
  http.get.mockResolvedValue({ data: body });

  render(<ReconciliationQueuePage />);

  await waitFor(() =>
    expect(screen.getByText(/1 order on this page was skipped/)).toBeTruthy(),
  );
  expect(screen.getByText(/stays out of the list until that is repaired/)).toBeTruthy();
  expect(screen.getByText(/order-1/)).toBeTruthy();
  // The workable row is still on the page: the count explains a gap, it does not replace the list.
  expect(screen.queryByText(/Nothing is waiting for a decision/)).toBeNull();
});

it("says nothing on the page could be shown when every row was skipped, not that nothing is waiting", async () => {
  const allSkipped = Array.from({ length: 20 }, (_, i) => stamped(`order-${i + 1}`, null, i + 1));
  const body = await bodyFromRoute(allSkipped, 20);
  // The shape that makes the plain empty sentence a false all-clear: no rows, a full page skipped.
  expect(body.orders).toEqual([]);
  expect(body.skipped).toBe(20);
  expect(body.total).toBe(20);
  http.get.mockResolvedValue({ data: body });

  render(<ReconciliationQueuePage />);

  // The banner above carries this page now: it renders on every skipped count, so the card that
  // used to say this one screen lower is suppressed and the page says it once.
  await waitFor(() =>
    expect(screen.getByText(/20 orders on this page were skipped/)).toBeTruthy(),
  );
  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByText("Nothing on this page could be shown.")).toBeNull();
  expect(screen.queryByText(/are stamped and waiting/)).toBeNull();
  expect(screen.queryByText("Nothing is waiting for a decision.")).toBeNull();
});

// The rows behind a skipped page are still stamped and still reachable. The all-skipped shape used
// to replace the list, the total and the pager together - the footer sat inside the rows.length > 0
// branch - so an operator on page one of two whose twenty rows were all skipped saw the ids and
// nothing else: no "40 orders waiting", no "Page 1 of 2", no enabled Next, and no page query
// parameter to reload with. That is the row's own defect in a new branch.
it("keeps the total and a working pager on a page whose every row was skipped", async () => {
  const allSkipped = Array.from({ length: 20 }, (_, i) => stamped(`order-${i + 1}`, null, i + 1));
  const body = await bodyFromRoute(allSkipped, 40);
  expect(body.total).toBe(40);
  expect(body.totalPages).toBe(2);
  http.get.mockResolvedValue({ data: body });

  render(<ReconciliationQueuePage />);

  await waitFor(() =>
    expect(screen.getByText(/20 orders on this page were skipped/)).toBeTruthy(),
  );
  // How much is behind the page, and which page this is.
  expect(screen.getByText(/40 orders waiting/)).toBeTruthy();
  expect(screen.getByText(/Page 1 of 2/)).toBeTruthy();
  // And the control that reaches them is not disabled.
  const next = screen.getByRole("button", { name: /Next/ });
  expect((next as HTMLButtonElement).disabled).toBe(false);
});
