/**
 * @jest-environment jsdom
 */
// The admin order header's Refunded row printed `refundedMinor` whenever it was positive,
// and that field is not the money that went back: it is the cap a decision committed to, and
// it also carries reservations (cases.ts:1421 - a cash decision writes its amount there before
// anything is paid). So an order whose case committed 200.00 and whose hand payout settled
// 50.00 read "Refunded: 200.00 EGP" on the surface where an admin decides what to do next,
// while the seller's card, netRevenueOf and the refund queue all priced the same order from
// the settled figure. Two screens, one order, two amounts.
//
// The row now names both figures when they differ, and keeps one figure when there is only one
// to name. Three shapes: both figures apart, both figures equal, and the committed figure alone.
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

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

// The order total is deliberately none of the refund figures, so a bare "200.00 EGP" found on
// the screen cannot be the total line wearing the row's clothes.
const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 500,
  discountAmount: 0,
  createdAt: "2026-12-11T10:00:00Z",
  items: [],
  ...extra,
});

const wire = (orderBody: any) => {
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/")) return Promise.reject({ response: { status: 404 } });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

const renderHeader = async (orderBody: any) => {
  wire(orderBody);
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
};

it("names the committed figure and the settled one when the money that moved is less", async () => {
  await renderHeader(order({ refundStatus: "refunded", refundedMinor: 20000, refundSettledMinor: 5000 }));
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("200.00 EGP committed, 50.00 EGP settled")).toBeTruthy();
  // The cap alone is the claim this row must not make: it says 200.00 came back.
  expect(screen.queryByText("200.00 EGP")).toBeNull();
  // And the total line still prices the order, so the null above is about the refund row.
  expect(screen.getByText("500.00 EGP")).toBeTruthy();
});

it("prints one figure when the commitment and the money that moved agree", async () => {
  await renderHeader(order({ refundStatus: "refunded", refundedMinor: 20000, refundSettledMinor: 20000 }));
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("200.00 EGP")).toBeTruthy();
  expect(screen.queryByText(/committed/)).toBeNull();
  expect(screen.queryByText(/settled/)).toBeNull();
});

it("says a commitment with nothing settled is a commitment, not money that came back", async () => {
  // The cash decision's shape: the amount is in refundedMinor before anything is paid
  // (cases.ts:1421). The bare figure here would be the worst of the three, because nothing
  // went back at all.
  await renderHeader(order({ refundStatus: "manual", refundedMinor: 20000 }));
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("200.00 EGP committed, nothing settled")).toBeTruthy();
  expect(screen.queryByText("200.00 EGP")).toBeNull();
});
