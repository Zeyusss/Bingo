/**
 * @jest-environment jsdom
 */
// The cases queue names an order by its number, the way every other screen does.
//
// This page printed six characters of the order's id, and the fix is that it now names the order
// through `orderReferenceOf` like every other screen.
//
// What this file cannot prove, and does not: that the number reaches it. The first version of this
// header claimed the route had sent `orderNumber` beside `orderId` since the numbers landed, citing
// a comment in `cases.ts` - but that comment belongs to `listSellerHelpRequests`, a different
// handler that sends a formatted `orderRef`, and `listCases` (the handler behind
// `GET /order/api/cases`) selected neither the column nor the field. So the page read a field
// nothing sent, every row fell back to the id fragment, and this spec passed anyway because it
// mocks the transport and hands the page a number. The select and the response are pinned in
// `cases-queue-sends-order-number.spec.ts`; what is left here is display, and the case below reds
// if the cell stops reading the number a row carries.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import CasesQueuePage from "../../apps/admin-ui/src/app/dashboard/cases/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  orderId: "ord_01HZX9ABCDEFGH",
  orderNumber: "ORD-1042",
  userId: "user-bbbbbb",
  shopId: "shop-cccccc",
  status: "awaiting_seller",
  type: "damaged",
  openedAt: hoursAgo(72),
  adminRequestAt: hoursAgo(53),
  adminRequestDueAt: hoursAgo(5),
  sellerAnsweredAt: null,
  sellerMessagedAt: null,
  decidedAt: null,
  ...over,
});

const respondWith = (cases: any[]) =>
  getMock.mockResolvedValue({ data: { cases, total: cases.length, totalPages: 1 } });

it("prints the order's number as the way into the order", async () => {
  respondWith([caseRow()]);
  render(<CasesQueuePage />);

  const link = await screen.findByRole("link", { name: "ORD-1042" });
  // The id is still the destination and still the hover title: it is what the order route and
  // the provider use, and a number is a label, not a key.
  expect(link.getAttribute("href")).toBe("/order/ord_01HZX9ABCDEFGH");
  expect(link.getAttribute("title")).toBe("ord_01HZX9ABCDEFGH");
});

it("falls back to the shared fragment on a case whose order carries no number", async () => {
  respondWith([caseRow({ orderNumber: null })]);
  render(<CasesQueuePage />);

  const fragment = `#${"ord_01HZX9ABCDEFGH".slice(-6).toUpperCase()}`;
  await waitFor(() => expect(screen.getByRole("link", { name: fragment })).toBeTruthy());
});
