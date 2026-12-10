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
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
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

// The shape a delivered order really has: the ship step sets deliveryStatus
// "Delivered" and leaves status "Paid", which is what orders.ts writes when an
// order reaches the buyer. A fixture with status "Delivered" would not mirror any
// row the database holds.
it("does not present the promise as still to come once the order is delivered", async () => {
  getMock.mockResolvedValue({
    data: { order: { ...baseOrder, status: "Paid", deliveryStatus: "Delivered" } },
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

// A cancelled order keeps its estimate: nothing in the repo clears
// `estimatedDeliveryAt`, and both cancel paths - the dispute resolution and the
// case-decision cancel, which accepts a shipped order - write deliveryStatus
// "Cancelled" and leave the date in place. So the page printed "Cancelled", a
// refund line, and a delivery promise for a parcel that is not coming.
it("does not present the promise on a cancelled order", async () => {
  getMock.mockResolvedValue({
    data: { order: { ...baseOrder, status: "Cancelled", deliveryStatus: "Cancelled" } },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/200 EGP/)).toBeTruthy());
  expect(screen.queryByText(/Estimated delivery/)).toBeNull();
});
