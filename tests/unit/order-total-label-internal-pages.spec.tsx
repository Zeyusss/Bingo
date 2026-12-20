/**
 * @jest-environment jsdom
 */
// The total line and the payment status colour on the two internal order pages
// (row 512).
//
// Both pages printed "Total Paid:" over whatever number the line held, and both
// painted the status green whenever it read "Paid", so a cash order whose cash
// had not been collected, and a refunded order whose money had been given back,
// read as settled to the seller and to support. The buyer page already decided
// this by what the line holds; these drive the real seller and admin pages the
// same way and look at the screen.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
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
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

const sellerGetMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => sellerGetMock(...args), put: jest.fn() },
}));
const adminGetMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => adminGetMock(...args), put: jest.fn() },
}));

import SellerOrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";
import AdminOrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  sellerGetMock.mockReset();
  adminGetMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Pending",
  deliveryStatus: "Ordered",
  total: 200,
  discountAmount: 0,
  paymentMethod: "Cash on Delivery",
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

// The admin page prints the fold, not the column, so an admin fixture without one reads `Unknown`
// and the status-line lookups below would miss. This file is about the money line's wording, so
// the fold is given the word the case means the row to have - it is not asserting the fold here.
const adminOrder = (extra: any = {}) => {
  const row = order(extra);
  // The page prints the headline's label, so the fixture carries the word the case means the row
  // to have. This file is about the money line's wording, not the status vocabulary.
  return { ...row, state: { status: row.status }, stateKnown: true, orderHeadline: { label: row.status } };
};

describe("seller order page", () => {
  it("calls the line the order total while the cash has not been collected", async () => {
    // A cash on delivery order reads Pending until the cash is in hand. The
    // seller must not read that as money received.
    sellerGetMock.mockResolvedValue({ data: { order: order() } });

    render(<SellerOrderPage />);

    await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
    expect(screen.getByText("Order total:")).toBeTruthy();
    expect(screen.queryByText("Total Paid:")).toBeNull();
    expect(screen.getByText("Pending").className).not.toContain("green");
  });

  it("calls it the total paid once the order is paid", async () => {
    sellerGetMock.mockResolvedValue({
      data: { order: order({ status: "Paid", paymentMethod: "Credit Card" }) },
    });

    render(<SellerOrderPage />);

    await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
    expect(screen.queryByText("Order total:")).toBeNull();
    expect(screen.getByText("Paid").className).toContain("green");
  });

  it("does not call it paid when the money has been refunded", async () => {
    // A refund made in the payment provider's dashboard moves the money and only
    // sets refundStatus; the order still reads Paid. The seller has nothing, and
    // the page must not paint it as money in hand.
    //
    // Row 1222 moved the word as well as the colour: this case used to assert
    // that the status still read "Paid" with an amber colour, and that made the
    // colour the only thing carrying the money fact. The words now say what the
    // colour said, which is the assertion below.
    //
    // The total's label moved too, on purpose and in the other direction: it used
    // to follow the paid predicate, so a fully refunded order called its total
    // "Order total" - the label that says the order never took money. The label
    // now answers "was this order ever paid?", and a fully refunded order was.
    sellerGetMock.mockResolvedValue({
      data: {
        order: order({ status: "Paid", paymentMethod: "Credit Card", refundStatus: "refunded" }),
      },
    });

    render(<SellerOrderPage />);

    await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
    expect(screen.getByText("Total Paid:")).toBeTruthy();
    expect(screen.queryByText("Order total:")).toBeNull();
    expect(screen.queryByText("Paid")).toBeNull();
    expect(screen.getByText("Refunded in full").className).not.toContain("green");
  });
});

describe("admin order page", () => {
  it("calls the line the order total while the cash has not been collected", async () => {
    adminGetMock.mockResolvedValue({ data: { order: adminOrder() } });

    render(<AdminOrderPage />);

    await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
    expect(screen.getByText("Order total:")).toBeTruthy();
    expect(screen.queryByText("Total Paid:")).toBeNull();
    expect(screen.getByText("Pending").className).not.toContain("green");
  });

  it("calls it the total paid once the order is paid", async () => {
    adminGetMock.mockResolvedValue({
      data: { order: adminOrder({ status: "Paid", paymentMethod: "Credit Card" }) },
    });

    render(<AdminOrderPage />);

    await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
    expect(screen.queryByText("Order total:")).toBeNull();
    expect(screen.getByText("Paid").className).toContain("green");
  });

  it("does not call it paid when the money has been refunded", async () => {
    adminGetMock.mockResolvedValue({
      data: {
        order: adminOrder({ status: "Paid", paymentMethod: "Credit Card", refundStatus: "refunded" }),
      },
    });

    render(<AdminOrderPage />);

    await waitFor(() => expect(screen.getByText("Order status:")).toBeTruthy());
    // The label answers "was this order ever paid?", not "is it still paid?" - the same question the
    // seller page asks, and the same answer it gives. A fully refunded order was paid, and calling
    // its total "Order total:" tells support the order never took money. This case asserted the old
    // label until the admin page started reading the seller summary's rule (the shared
    // orderTotalLabel), which is when the assertion stopped describing the screen.
    //
    // The arm that has to keep the old word is the cash order two cases above, in this same describe:
    // nothing has happened to that money, so "Order total:" is still the true label there. If every
    // arm ever read "Total Paid:", that case is what reds.
    expect(screen.getByText("Total Paid:")).toBeTruthy();
    expect(screen.queryByText("Order total:")).toBeNull();
    // The status word and the colour are unchanged by that: the order still reads Paid, and it is
    // still not painted green, because the money came back.
    expect(screen.getByText("Paid").className).not.toContain("green");
  });
});
