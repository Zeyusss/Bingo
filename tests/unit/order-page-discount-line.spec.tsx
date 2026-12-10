/**
 * @jest-environment jsdom
 */
// Row 511. The buyer's order page printed the coupon's face value next to the
// amount it actually took off, with nothing saying why they differ, and printed
// a percentage as a bare number: a 20% coupon read "20 off", which is EGP 20 to
// anyone reading it. Both numbers are true; the page has to say which is which.
//
// This renders the real page and reads the discount line.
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
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${Number(value).toFixed(2)} EGP`,
}));
const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args) },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const orderWith = (couponCode: any, discountAmount: number) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 100,
  discountAmount,
  couponCode,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
});

afterEach(cleanup);

it("says why a capped flat coupon took off less than its face value", async () => {
  getMock.mockResolvedValue({
    data: { order: orderWith({ discountType: "flat", discountValue: 20, public_name: "Twenty off" }, 10) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Discount Applied/)).toBeTruthy());
  const line = screen.getByText(/Discount Applied/).closest("p")?.textContent ?? "";
  // One number, and the reason the other is not it.
  expect(line).toContain("-10.00 EGP");
  expect(line).toContain("(20.00 off, capped at the 10.00 of eligible items)");
  expect(line).not.toContain("20 EGP off");
});

it("writes a percentage coupon as a percentage", async () => {
  getMock.mockResolvedValue({
    data: { order: orderWith({ discountType: "percentage", discountValue: 20, public_name: "Twenty percent" }, 2.98) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Discount Applied/)).toBeTruthy());
  const line = screen.getByText(/Discount Applied/).closest("p")?.textContent ?? "";
  expect(line).toContain("-2.98 EGP");
  expect(line).toContain("(20% off)");
  // The bare number is what made a 20% coupon read as EGP 20.
  expect(line).not.toMatch(/\(20 off/);
});

it("leaves a flat coupon that took off its full value as one figure and one note", async () => {
  getMock.mockResolvedValue({
    data: { order: orderWith({ discountType: "flat", discountValue: 20, public_name: "Twenty off" }, 20) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Discount Applied/)).toBeTruthy());
  const line = screen.getByText(/Discount Applied/).closest("p")?.textContent ?? "";
  expect(line).toContain("-20.00 EGP");
  expect(line).toContain("(20.00 off)");
  expect(line).not.toContain("capped");
});
