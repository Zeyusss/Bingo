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
// The card's other rows, read the same way: the money has its own row, and this cut must not have
// moved any of it into the status row's label.
const rowText = (label: string) => screen.getByText(label).parentElement?.textContent ?? "";

const renderPage = async (orderBody: any) => {
  wire(orderBody);
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
};

it("prints the headline's word when the column and the fold disagree", async () => {
  // The disagreement itself: the stored column says the order is paid, the order's own log says it
  // was cancelled. The list prints Cancelled for this row; this page must print the same word.
  await renderPage(
    orderWith({ status: "Paid", state: { status: "Cancelled" }, stateKnown: true, orderHeadline: { label: "Cancelled" } }),
  );

  await waitFor(() => expect(statusRow()).toContain("Cancelled"));
  expect(statusRow()).not.toContain("Paid");
});

it("prints the fold's word when the column is the stale one", async () => {
  // The same disagreement the other way round: the column still says the order was cancelled and
  // the order's own log has since moved it on. Two cases in one direction would pass together if
  // the row ever fell back to "whichever of the two is not the first one", so the pair is here to
  // make a swap visible rather than a single agreement.
  await renderPage(
    orderWith({ status: "Cancelled", state: { status: "Paid" }, stateKnown: true, orderHeadline: { label: "Paid" } }),
  );

  await waitFor(() => expect(statusRow()).toContain("Paid"));
  expect(statusRow()).not.toContain("Cancelled");
});

it("prints the headline's refund word where the fold's raw status still says Paid", async () => {
  // The vocabulary row: `state.status` is the fold's raw status, and a refunded order's raw status
  // stays Paid - the money moves in the refund columns, not in the status. The label is where the
  // refund vocabulary lives, and it is what the dashboard badge and the buyer's pages print. A page
  // printing `state.status` says Paid here while the dashboard says Refunded about the same order.
  await renderPage(
    orderWith({
      status: "Paid",
      state: { status: "Paid" },
      stateKnown: true,
      refundStatus: "manual_pending",
      orderHeadline: { label: "Refund by hand" },
    }),
  );

  await waitFor(() => expect(statusRow()).toContain("Refund by hand"));
  expect(statusRow()).not.toContain("Paid");
});

it("leaves the money on the Refunded row when the status row takes the headline's word", async () => {
  // The half a widening can break without touching the word: the detail payload now carries
  // `orderHeadline` for every audience, and the row that reads it must still be the row that
  // prints a word. If the figure ever rides along inside the label - or the status row starts
  // printing the total - the case above stays green, because "Refund by hand" is still there.
  // This is the assertion that catches it, and the Refunded row is where the figure has to stay.
  await renderPage(
    orderWith({
      status: "Paid",
      state: { status: "Paid" },
      stateKnown: true,
      refundStatus: "manual_pending",
      refundedMinor: 30000,
      refundSettledMinor: 30000,
      orderHeadline: { label: "Refund by hand" },
    }),
  );

  await waitFor(() => expect(rowText("Order status:")).toContain("Refund by hand"));
  expect(rowText("Order status:")).not.toMatch(/300/);
  expect(rowText("Refunded:")).toMatch(/300/);
});

it("prints Unknown when the fold could not be read, and never the column", async () => {
  // An order with no rows in its log yet: `state` is null and `stateKnown` says so. The column is
  // the one thing this row may not print, because printing it would hide the rows this reads
  // differently from the list - which is the defect the row exists for.
  await renderPage(
    orderWith({ status: "Paid", state: null, stateKnown: false, orderHeadline: { label: "We cannot show this order's status." } }),
  );

  await waitFor(() => expect(statusRow()).toContain("Unknown"));
  expect(statusRow()).not.toContain("Paid");
});
