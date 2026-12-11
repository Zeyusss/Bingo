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
  await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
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
  await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
  expect(screen.queryByText("Shop:")).toBeNull();
});
