/**
 * @jest-environment jsdom
 */
// The fixed scroll-to-top control sits over the end of the buyer's order page.
//
// Measured on the live stack at master 9fe54c5f, order 6b338b4d642ee02f5b66a61a, 390x844 scrolled
// to the maximum: the last row of the order-items card carried "1,550.00 EGP" at x238-x353,
// y687-y743 and the control sat at x318-x366, y700-y748 - 35px across, 43px down, over the EGP at
// the end of the price. Nothing was overflowing: innerWidth, documentElement.scrollWidth and
// body.scrollWidth were all 390 and the price text was complete. The page simply did not reserve
// room for a control that is fixed.
//
// jsdom lays nothing out, so this cannot assert the two boxes miss each other. What it asserts is
// the number that decides it: the page reserves at least the band the control occupies, which is
// its height plus its offset from the bottom edge. A case that asserted a class name would pass
// with a padding that is too small; this one fails on a number.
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
import {
  SCROLL_TO_TOP_BAND_REM,
  SCROLL_TO_TOP_CLEARANCE_REM,
} from "../../apps/user-ui/src/shared/components/homepage/ScrollToTopButton";

const order = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  paymentMethod: "Credit Card",
  total: 1550,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  status: "Paid",
  deliveryStatus: "Shipped",
};

afterEach(cleanup);

it("reserves the band the fixed scroll-to-top control occupies, in rem, so no row can come to rest under it", async () => {
  getMock.mockResolvedValue({ data: { order } });

  render(<OrderPage />);
  await waitFor(() => expect(getMock).toHaveBeenCalled());

  const root = await screen.findByTestId("order-page");
  const reserved = String(root.style.paddingBottom || "");

  // The unit first, because it is the defect and not a detail of it: the control is sized in rem by
  // its classes, and this page reserved a constant number of pixels, which is right only at the 16px
  // root a browser gives by default. jsdom keeps what the page set, so a `160` here reads "160px" -
  // and a bare `parseFloat` would accept it against a band that is now also a number.
  const rem = reserved.match(/^(\d+(?:\.\d+)?)rem$/);
  expect(rem).not.toBeNull();

  // Then the amount: the band the control occupies, plus the clearance the page adds so its last row
  // is not merely touching it.
  const amount = Number(rem![1]);
  expect(amount).toBeGreaterThanOrEqual(SCROLL_TO_TOP_BAND_REM + SCROLL_TO_TOP_CLEARANCE_REM);

  // And the literal, because both sides above move together: a band that lost its offset (3 instead
  // of 9) or a clearance that fell to zero would keep that assertion green. 10rem is the control's
  // 6rem offset plus its 3rem height plus 1rem of clearance, at any root font size.
  expect(amount).toBe(10);
});
