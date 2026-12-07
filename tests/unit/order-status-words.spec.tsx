/**
 * @jest-environment jsdom
 */
// The order status word on the buyer's page and on the seller's screens (row
// 504).
//
// The seller's order detail and order list printed the database token itself:
// a checkout that was given up read "abandoned", and one whose card payment had
// not arrived read "pending_payment", while the buyer's page called the same two
// states "Closed without payment" and "Waiting for payment". The words now live
// in packages/utils/order-status.ts and both sides read them.
//
// The buyer's assertions are here on purpose: the move must not reword a screen
// that was already right, so every word the buyer reads is pinned as it was
// before the function moved.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0f0f0f0f0f0f0f0f0f0", id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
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

const buyerGetMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => buyerGetMock(...args), post: jest.fn(), put: jest.fn() },
}));
const sellerGetMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => sellerGetMock(...args), post: jest.fn(), put: jest.fn() },
}));

import BuyerOrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import SellerOrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";
import { orderStatusLabel } from "@packages/utils/order-status";

afterEach(() => {
  cleanup();
  buyerGetMock.mockReset();
  sellerGetMock.mockReset();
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

describe("orderStatusLabel", () => {
  it("says the buyer's words for every status the product can store", () => {
    // Pinned as literals, not read back from the map: these are the strings the
    // buyer's page showed before the function moved out of it.
    expect(orderStatusLabel("Paid")).toBe("Paid");
    expect(orderStatusLabel("pending_payment")).toBe("Waiting for payment");
    expect(orderStatusLabel("Pending")).toBe("Pending");
    expect(orderStatusLabel("pending")).toBe("Pending");
    expect(orderStatusLabel("Ordered")).toBe("Ordered");
    expect(orderStatusLabel("Delivered")).toBe("Delivered");
    expect(orderStatusLabel("Cancelled")).toBe("Cancelled");
    expect(orderStatusLabel("abandoned")).toBe("Closed without payment");
  });

  it("spells out a token it has no word for, rather than hiding it", () => {
    // A status added later must still read as something; the underscores are the
    // only thing stripped, and nothing is invented.
    expect(orderStatusLabel("some_new_state")).toBe("some new state");
    expect(orderStatusLabel("")).toBe("");
    expect(orderStatusLabel(undefined)).toBe("");
  });
});

describe("buyer order page", () => {
  it("keeps saying the words it said before the map moved", async () => {
    buyerGetMock.mockResolvedValue({ data: { order: order({ status: "pending_payment" }) } });

    render(<BuyerOrderPage />);

    await waitFor(() => expect(screen.getByText("Waiting for payment")).toBeTruthy());
    expect(screen.queryByText("pending_payment")).toBeNull();
  });

  it("still calls a given-up checkout closed rather than abandoned", async () => {
    buyerGetMock.mockResolvedValue({ data: { order: order({ status: "abandoned" }) } });

    render(<BuyerOrderPage />);

    await waitFor(() => expect(screen.getByText("Closed without payment")).toBeTruthy());
    expect(screen.queryByText("abandoned")).toBeNull();
  });
});

describe("seller order page", () => {
  it("says the checkout is waiting for payment, not the token", async () => {
    sellerGetMock.mockResolvedValue({ data: { order: order({ status: "pending_payment" }) } });

    render(<SellerOrderPage />);

    await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
    expect(screen.getByText("Waiting for payment")).toBeTruthy();
    expect(screen.queryByText("pending_payment")).toBeNull();
  });

  it("says a given-up checkout was closed without payment", async () => {
    sellerGetMock.mockResolvedValue({ data: { order: order({ status: "abandoned" }) } });

    render(<SellerOrderPage />);

    await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
    expect(screen.getByText("Closed without payment")).toBeTruthy();
    expect(screen.queryByText("abandoned")).toBeNull();
  });

  it("leaves a status that is already a word alone", async () => {
    sellerGetMock.mockResolvedValue({ data: { order: order({ status: "Pending" }) } });

    render(<SellerOrderPage />);

    await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
    expect(screen.getByText("Pending")).toBeTruthy();
  });
});
