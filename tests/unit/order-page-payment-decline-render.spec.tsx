/**
 * @jest-environment jsdom
 */
// The buyer's order page after a declined card attempt.
//
// The webhook records the decline on the order and, before this, nothing showed
// it: the page printed the order status and a total and left the buyer to work
// out why nothing had been paid. This drives the real page with a declined order
// and looks at the screen.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0f0f0f0f0f0f0f0f0f0" }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@packages/utils/currency", () => ({
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args) },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const declinedOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "pending_payment",
  paymentMethod: "Credit Card",
  total: 200,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  lastPaymentError: "card_declined: Your card was declined.",
  paymentFailureCount: 2,
};

afterEach(cleanup);

it("tells the buyer the card was declined and how to try again", async () => {
  getMock.mockResolvedValue({ data: { order: declinedOrder } });

  render(<OrderPage />);

  await waitFor(() =>
    expect(
      screen.getByText(
        "Your card payment did not go through 2 times. Your card was declined.",
      ),
    ).toBeTruthy(),
  );
  // What is promised is only what is certainly true: nothing was charged, and
  // the cart is where a retry starts. Not that the items are still in it - the
  // cart is shared, so a second checkout that pays clears those rows while this
  // order is still waiting.
  expect(screen.getByText(/No payment has gone through for this order/)).toBeTruthy();
  expect(screen.getByText("try the payment again")).toBeTruthy();
});

it("still tells the buyer when the attempt recorded no reason", async () => {
  // The worst case: the payment failed and Stripe gave nothing to quote. Hiding
  // the block here would leave a buyer with a dead order and no explanation.
  getMock.mockResolvedValue({
    data: { order: { ...declinedOrder, lastPaymentError: "no reason given", paymentFailureCount: 1 } },
  });

  render(<OrderPage />);

  await waitFor(() =>
    expect(
      screen.getByText("Your card payment did not go through, and no reason was given."),
    ).toBeTruthy(),
  );
  expect(screen.getByText(/No payment has gone through for this order/)).toBeTruthy();
});

it("prints a human status and does not say Paid while the order waits", async () => {
  getMock.mockResolvedValue({ data: { order: declinedOrder } });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Waiting for payment")).toBeTruthy());
  expect(screen.queryByText("pending_payment")).toBeNull();
  expect(screen.getByText("Order total")).toBeTruthy();
  expect(screen.queryByText("Total Paid")).toBeNull();
});

it("says nothing about a decline once the order is paid", async () => {
  getMock.mockResolvedValue({ data: { order: { ...declinedOrder, status: "Paid" } } });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Payment Status/)).toBeTruthy());
  expect(screen.queryByText(/did not go through/)).toBeNull();
});
