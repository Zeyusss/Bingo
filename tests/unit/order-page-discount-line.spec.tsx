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

const orderWith = (
  couponCode: any,
  discountAmount: number,
  couponCodeUsed: string | null = "SAVE20",
  couponTerms: any = null,
) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 100,
  discountAmount,
  couponCode,
  couponCodeUsed,
  couponTerms,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
});

afterEach(cleanup);

// Row 1357: the page printed the coupon row's CURRENT terms beside what an old order actually
// took off, so a code edited from 20% to 10% after the sale made that order say "10% off" next to
// the money 20% took. The order stores the code string and the amount; those are what it prints.
it("prints the amount it stores, and never the coupon row's current terms", async () => {
  getMock.mockResolvedValue({
    data: { order: orderWith({ discountType: "percentage", discountValue: 20, public_name: "Twenty percent" }, 2.98) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Discount Applied/)).toBeTruthy());
  const line = screen.getByText(/Discount Applied/).closest("p")?.textContent ?? "";
  expect(line).toContain("-2.98 EGP");
  // The row says 20% today. Nothing on this page may say that about this sale.
  expect(line).not.toContain("20%");
  expect(line).not.toContain("off");
  expect(document.body.textContent).not.toContain("Twenty percent");
});

it("names the code the order stores, and says the terms are not recorded", async () => {
  getMock.mockResolvedValue({
    data: { order: orderWith({ discountType: "flat", discountValue: 20, public_name: "Twenty off" }, 10, "SAVE20") },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Coupon :/)).toBeTruthy());
  const coupon = screen.getByText(/Coupon :/).closest("p")?.textContent ?? "";
  expect(coupon).toContain("SAVE20");
  expect(screen.getByText(/terms are not recorded for this order/)).toBeTruthy();
});

it("names a code whose row no longer exists, rather than printing nothing for it", async () => {
  getMock.mockResolvedValue({ data: { order: orderWith(null, 10, "GONE10") } });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Coupon :/)).toBeTruthy());
  expect(screen.getByText(/Coupon :/).closest("p")?.textContent).toContain("GONE10");
});

it("says nothing about a coupon when the order carried none", async () => {
  // An order with no coupon is not an order whose coupon terms are unknown: neither sentence may
  // print, which is why the two are separate lines rather than one.
  getMock.mockResolvedValue({ data: { order: orderWith(null, 0, null) } });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Date :/)).toBeTruthy());
  expect(screen.queryByText(/Coupon :/)).toBeNull();
  expect(screen.queryByText(/terms are not recorded/)).toBeNull();
});

// Cut 2: the terms the order recorded are the ones it prints, and a code edited after the sale
// cannot reach them.
it("prints the terms the order recorded, not the coupon row's current ones", async () => {
  getMock.mockResolvedValue({
    data: {
      order: orderWith(
        { discountType: "percentage", discountValue: 10, public_name: "Ten percent today" },
        20,
        "SAVE20",
        { discountType: "percentage", discountValue: 20, code: "SAVE20" },
      ),
    },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Discount Applied/)).toBeTruthy());
  const line = screen.getByText(/Discount Applied/).closest("p")?.textContent ?? "";
  expect(line).toContain("-20.00 EGP");
  expect(line).toContain("(20% off)");
  // The row says 10% today. The order says what it was sold at.
  expect(line).not.toContain("10%");
  expect(screen.queryByText(/terms are not recorded/)).toBeNull();
});

it("says the terms were not recorded only when the order has no snapshot", async () => {
  getMock.mockResolvedValue({
    data: { order: orderWith({ discountType: "percentage", discountValue: 10 }, 20, "SAVE20", null) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/terms are not recorded/)).toBeTruthy());
  // And it does not reach for the row it can see.
  expect(document.body.textContent).not.toContain("10%");
});
