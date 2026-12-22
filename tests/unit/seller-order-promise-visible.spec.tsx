/**
 * @jest-environment jsdom
 */
// The date the seller promised, on the seller's own order page.
//
// Row 513. The seller's page wrote estimatedDeliveryAt when the status moved to
// Shipped and never read it back, so the one person who could not check the
// promise was the person who made it, and the only way to change it was to move
// the status again. The buyer's page has shown the date all along.
//
// The date is not always the seller's: when they leave the field empty the
// platform promises seven days from shipping, and an admin can override it. The
// page says which, because a seller held to a date they did not choose should be
// able to see that.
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

const sellerGetMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => sellerGetMock(...args), put: jest.fn() },
}));

import SellerOrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

const order = (extra: any = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  deliveryStatus: "Shipped",
  total: 200,
  discountAmount: 0,
  paymentMethod: "Credit Card",
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  estimatedDeliveryAt: "2026-12-05T00:00:00.000Z",
  estimatedDeliverySource: "seller",
  ...extra,
});

afterEach(() => {
  cleanup();
  sellerGetMock.mockReset();
});

it("shows the seller the date they promised the buyer", async () => {
  sellerGetMock.mockResolvedValue({ data: { order: order() } });

  render(<SellerOrderPage />);

  await waitFor(() => expect(screen.getByText(/Promised delivery/)).toBeTruthy());
  expect(screen.getByText(/5 Dec 2026/)).toBeTruthy();
  // Their own promise carries no qualifier, and no not-recorded note either.
  expect(screen.queryByText(/set by the platform/)).toBeNull();
  expect(screen.queryByText(/set by an admin/)).toBeNull();
  expect(screen.queryByText(/not recorded on this order/)).toBeNull();
});

it("says when the date was the platform's, not the seller's", async () => {
  sellerGetMock.mockResolvedValue({
    data: { order: order({ estimatedDeliverySource: "platform_default" }) },
  });

  render(<SellerOrderPage />);

  await waitFor(() => expect(screen.getByText(/5 Dec 2026/)).toBeTruthy());
  expect(screen.getByText(/set by the platform when you shipped/)).toBeTruthy();
});

// An admin can set the date from the same endpoint, and it is the arm a seller is
// most likely to be startled by: an admin's date presented as their own. The case
// asserts the qualifier, so deleting the arm turns it red - the fallback would
// print the not-recorded note instead.
it("says when an admin set the date", async () => {
  sellerGetMock.mockResolvedValue({
    data: { order: order({ estimatedDeliverySource: "admin_override" }) },
  });

  render(<SellerOrderPage />);

  await waitFor(() => expect(screen.getByText(/5 Dec 2026/)).toBeTruthy());
  expect(screen.getByText(/set by an admin/)).toBeTruthy();
  expect(screen.queryByText(/set by the platform/)).toBeNull();
});

// A null source is not a seller's promise. deliverySourceOf normalises any
// unrecognised stored value to null, and a row written before the column existed
// has no source at all, so the bare line would attribute someone else's date to
// the seller - the failure this row exists to prevent.
it("does not attribute a date with no recorded source to the seller", async () => {
  sellerGetMock.mockResolvedValue({
    data: { order: order({ estimatedDeliverySource: null }) },
  });

  render(<SellerOrderPage />);

  await waitFor(() => expect(screen.getByText(/5 Dec 2026/)).toBeTruthy());
  expect(screen.getByText(/who set this date is not recorded on this order/)).toBeTruthy();
  expect(screen.queryByText(/set by an admin/)).toBeNull();
  expect(screen.queryByText(/set by the platform/)).toBeNull();
});

it("shows nothing when no promise is set", async () => {
  sellerGetMock.mockResolvedValue({
    data: { order: order({ estimatedDeliveryAt: null, estimatedDeliverySource: null }) },
  });

  render(<SellerOrderPage />);

  // The page renders the order (the status control is there), and no promise line.
  await waitFor(() => expect(screen.getByText(/Update Delivery Status/)).toBeTruthy());
  expect(screen.queryByText(/Promised delivery/)).toBeNull();
});

// Row 3670-adjacent, the date-input half: the field's floor and ceiling are the
// shop's calendar days, not UTC's. The input only renders while the order sits on
// the step before Shipped ("Packed"), which is a property of the order the case
// hands the page, not an interaction it has to drive.
//
// The clock is frozen at 23:30 UTC on 5 Dec, which is 01:30 on the 6th in Cairo -
// the two hours of the day where a UTC slice and the shop's day disagree. Both
// literals are hard-coded from that clock on purpose: with `new Date().toISOString()
// .slice(0, 10)` the floor reads "2026-12-05" and this case goes red, and with
// formatDay it reads "6 Dec 2026", which a date input silently discards.
it("floors the delivery-date field on the shop's day, not UTC's", async () => {
  jest.useFakeTimers({ now: new Date("2026-12-05T23:30:00Z") });
  try {
    sellerGetMock.mockResolvedValue({ data: { order: order({ deliveryStatus: "Packed" }) } });

    const { container } = render(<SellerOrderPage />);

    await waitFor(() => expect(screen.getByText(/Promised delivery/)).toBeTruthy());
    const field = container.querySelector('input[type="date"]') as HTMLInputElement | null;
    expect(field).not.toBeNull();
    expect(field!.getAttribute("min")).toBe("2026-12-06");
    expect(field!.getAttribute("max")).toBe("2027-02-04");
  } finally {
    jest.useRealTimers();
  }
});
