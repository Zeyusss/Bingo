/**
 * @jest-environment jsdom
 */
// The reconciliation queue names an order by its number, not by six characters of its id.
//
// The screen printed `row.id.slice(-6)` in the Order cell and pasted the same fragment into the
// two "Why is order X being closed/completed?" prompts, while the buyer's page, the seller's
// screens and every other admin list name the same order ORD-1042 through the shared helper.
// A person deciding a row here then names it to somebody else - a colleague, the buyer, support -
// and the word they use has to be the word the rest of the platform uses, or the two ends of one
// conversation are talking about different orders.
//
// The id does not go anywhere: it stays the link's target and its hover title, and the copy
// button beside it still copies the full id, because that is what the URL and the provider use.
// What changes is which of the two the row puts in a person's hand.
//
// The fixture below carries a number, so these cases hold the number path. The fallback is
// covered by the older render suite, whose fixtures predate the column and still pass - which is
// the property the fallback exists for.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DEFAULT_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  orderNumber: "ORD-1042",
  status: "paid",
  total: 487,
  paymentMethod: "card",
  refundedMinor: null,
  refundSettledMinor: null,
  refundOwedMinor: null,
  needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  reconciliationKind: null,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const respondWith = (orders: any[]) =>
  http.get.mockResolvedValue({
    data: { success: true, orders, total: orders.length, totalPages: 1 },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

it("prints the number in the Order cell, and keeps the full id behind it", async () => {
  respondWith([row()]);
  render(<ReconciliationQueuePage />);

  const link = await screen.findByRole("link", { name: "ORD-1042" });
  // The id is still the destination and still what the row offers on hover: the number is a
  // label, and nothing here is allowed to make the id unreachable.
  expect(link.getAttribute("href")).toBe("/order/ord_01HZX9ABCDEFGH");
  expect(link.getAttribute("title")).toBe("ord_01HZX9ABCDEFGH");
  expect(screen.queryByRole("link", { name: "ABCDEFGH" })).toBeNull();
});

it("asks the reason in the same word the cell printed", async () => {
  respondWith([row()]);
  const asked = jest.spyOn(window, "prompt").mockReturnValue(null);
  render(<ReconciliationQueuePage />);

  fireEvent.click(await screen.findByText("Complete order"));
  await waitFor(() => expect(asked).toHaveBeenCalled());
  expect(String(asked.mock.calls[0][0])).toContain("Why is order ORD-1042 being completed?");
});

it("still names a row written before the numbers existed, rather than printing nothing", async () => {
  respondWith([row({ orderNumber: null })]);
  render(<ReconciliationQueuePage />);

  // The shared helper's fallback: a "#" and the six characters in upper case, which is what the
  // buyer's page prints for the same row. This screen printed the bare fragment before the cut,
  // so the two screens disagreed about a row that has no number; one helper is the fix.
  const fragment = `#${row().id.slice(-6).toUpperCase()}`;
  expect(await screen.findByRole("link", { name: fragment })).toBeTruthy();
});
