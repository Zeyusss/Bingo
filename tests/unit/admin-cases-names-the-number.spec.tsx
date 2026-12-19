/**
 * @jest-environment jsdom
 */
// The cases queue names an order by its number, the way every other screen does.
//
// The route has sent `orderNumber` beside `orderId` since the numbers landed - its own comment
// says why ("so a support agent reading this queue and a buyer reading their order are naming one
// order with one word") - and this page ignored it and printed six characters of the id. That is
// the same defect the reconciliation queue had one screen over: the field was on the wire and the
// screen did not read it.
//
// Display only, unlike the reconciliation queue: the payload already carries the column, so there
// is no select to guard here, and the case that would red if the field were dropped again is the
// one below, which renders a row with a number and reads the link's name.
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
