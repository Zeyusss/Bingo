/**
 * @jest-environment jsdom
 */
// The promise line on the buyer's order page, after the parcel arrived.
//
// Row 520. The page printed "Estimated delivery: <date>" whenever
// `estimatedDeliveryAt` was set, with no condition on `deliveryStatus`, so a
// delivered order still presented the seller's promise as something still to
// come - under a stepper that already said Delivered. A promise that has been
// kept is not a promise.
//
// The fix shows the line only while the order is not delivered. Both cases are
// here on purpose: a spec that only asserted the line's absence would go green
// if the line were deleted for every order.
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

const promised = new Date("2026-12-05T00:00:00Z").toISOString();

const baseOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  paymentMethod: "Credit Card",
  total: 200,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  estimatedDeliveryAt: promised,
};

afterEach(cleanup);

it("does not present the promise as still to come once the order is delivered", async () => {
  getMock.mockResolvedValue({
    data: { order: { ...baseOrder, status: "Delivered", deliveryStatus: "Delivered" } },
  });

  render(<OrderPage />);

  await waitFor(() => expect(getMock).toHaveBeenCalled());
  // The stepper renders, so the page has the order; the promise line is gone.
  await waitFor(() => expect(screen.getByText(/200 EGP/)).toBeTruthy());
  expect(screen.queryByText(/Estimated delivery/)).toBeNull();
});

it("still shows the promise while the order is on its way", async () => {
  getMock.mockResolvedValue({
    data: { order: { ...baseOrder, status: "Shipped", deliveryStatus: "Shipped" } },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Estimated delivery/)).toBeTruthy());
  expect(screen.getByText(/5 Dec 2026/)).toBeTruthy();
});
