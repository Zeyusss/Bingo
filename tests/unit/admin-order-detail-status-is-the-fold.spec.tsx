/**
 * @jest-environment jsdom
 */
// The admin order detail prints the fold, not the status column beside it.
//
// The row used to print `order.status`, the column a writer last stored, while the admin orders
// list and the buyer's page print the fold derived from the order's own log. The same order could
// therefore read Paid here and Cancelled on the list, two files apart, from one database. The page's
// payload already carries `state` and `stateKnown`, so this is the page's own read and no service
// change.
//
// When the fold cannot be read the row says Unknown rather than falling back to the column: a
// fallback would print the stored value on exactly the rows that are already wrong.
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const orderWith = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 300,
  discountAmount: 0,
  refundedMinor: 0,
  refundSettledMinor: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const wire = (orderBody: any) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

const statusRow = () => screen.getByText("Order status:").parentElement?.textContent ?? "";

const renderPage = async (orderBody: any) => {
  wire(orderBody);
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
};

it("prints the fold's word when the column and the fold disagree", async () => {
  // The disagreement itself: the stored column says the order is paid, the order's own log says it
  // was cancelled. The list prints Cancelled for this row; this page must print the same word.
  await renderPage(orderWith({ status: "Paid", state: { status: "Cancelled" }, stateKnown: true }));

  await waitFor(() => expect(statusRow()).toContain("Cancelled"));
  expect(statusRow()).not.toContain("Paid");
});

it("prints Unknown when the fold could not be read, and never the column", async () => {
  // An order with no rows in its log yet: `state` is null and `stateKnown` says so. The column is
  // the one thing this row may not print, because printing it would hide the rows this reads
  // differently from the list - which is the defect the row exists for.
  await renderPage(orderWith({ status: "Paid", state: null, stateKnown: false }));

  await waitFor(() => expect(statusRow()).toContain("Unknown"));
  expect(statusRow()).not.toContain("Paid");
});
