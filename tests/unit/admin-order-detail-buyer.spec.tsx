/**
 * @jest-environment jsdom
 */
// No admin order surface showed who bought the order, so support could not
// answer a buyer who wrote in without asking them for the address they wrote
// from. The admin order detail now shows the buyer's name and email when the
// admin audience of get-order-details carries them (row 283; the backend half
// adds `user: { name, email }` to that audience only).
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
  default: { get: (...args: any[]) => getMock(...args), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(cleanup);

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 100,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

it("shows the buyer's name and email on the admin order detail", async () => {
  getMock.mockResolvedValue({
    data: { order: order({ user: { name: "Amina", email: "amina@example.com" } }) },
  });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText(/amina@example\.com/)).toBeTruthy());
  expect(screen.getByText(/Amina/)).toBeTruthy();
  expect(screen.getByText("Buyer:")).toBeTruthy();
});

it("shows no buyer line when the response carries no buyer", async () => {
  getMock.mockResolvedValue({ data: { order: order() } });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
  expect(screen.queryByText("Buyer:")).toBeNull();
});

// The shop, which the page never named. The buyer line answered "who paid" and the screen
// still could not answer "whose order is this": a queue row carries the shop, the order
// page carried neither, and the case panel's confirm sentence debits the shop's balance.
it("shows the shop's name on the admin order detail", async () => {
  getMock.mockResolvedValue({
    data: { order: order({ user: { name: "Amina", email: "amina@example.com" }, shop: { id: "s1", name: "Cairo Bazaar" } }) },
  });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Shop:")).toBeTruthy());
  expect(screen.getByText("Cairo Bazaar")).toBeTruthy();
});

it("shows no shop line when the response carries no shop", async () => {
  getMock.mockResolvedValue({ data: { order: order() } });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
  expect(screen.queryByText("Shop:")).toBeNull();
});

// The refused refund record, on the screen an admin reads. The event carries no column, so the
// payload is the only way it reaches the page: a page that dropped the field would leave the trace
// to a query again, which is the state this cut exists to end.
it("shows a refused refund record on the admin order detail", async () => {
  getMock.mockResolvedValue({
    data: {
      order: order({
        refundRecordRefusals: [
          { at: "2026-12-22T08:00:00.000Z", amountMinor: 25_000, refundOutcome: "refunded", reason: "settled_elsewhere" },
        ],
      }),
    },
  });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByTestId("refund-record-refusals")).toBeTruthy());
  // The frame follows the reason now: "settled_elsewhere" refuses because something already owns the
  // record, so "never recorded it" was false precisely on the reason that raised it - and "write it
  // down from the payment record" was the instruction the refusal had just prevented. This asserts
  // the sentence the admin reads instead.
  const refusals = screen.getByTestId("refund-record-refusals").textContent ?? "";
  // Two clauses, not a fragment: the frame says the record belongs to something else, and the
  // reason says which - a fragment pin is what left this case asserting a sentence the frame no
  // longer prints.
  expect(refusals).toContain("This order is not the record");
  expect(refusals).toContain("already records a refund this write would have overwritten");
});

it("draws no refusal line when the order refused nothing", async () => {
  getMock.mockResolvedValue({ data: { order: order() } });
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
  expect(screen.queryByTestId("refund-record-refusals")).toBeNull();
});
