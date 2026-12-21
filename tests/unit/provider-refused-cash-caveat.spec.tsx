/**
 * @jest-environment jsdom
 */
// The buyer's page on a cash order whose refund the provider refused and a person then paid.
//
// The payload's `refundFailed` was computed from the raw stamp (`orders.ts:5368`), so a settled row
// still carried it. The page prints its own failure sentence for a cash order - `page.tsx:393`,
// `cashOrder && order?.refundFailed === true ? refundFailedLine(order) : null` - and the view's own
// caveat is null on the settled arm, so nothing suppressed it. The buyer read "an automatic attempt
// was made and did not go through" over a refund that had gone back.
//
// The payload is the service's, so these cases drive the page with both answers the service can
// send: what it sends now (the helper, false on a settled row) and what it sent before (the raw
// stamp, true). The first must print no failure sentence; the second is the control, and it is what
// the page did with the old payload.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
jest.mock("next/navigation", () => ({ useParams: () => ({ orderId: mockOrderId }) }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => getMock(...a), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { refundFailedLine } from "@packages/utils/refund-status";

// A cash order the provider refused and a person then paid: the money is back and the stamp is on.
const settledCashOrder = (refundFailed: boolean) => ({
  id: mockOrderId,
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  paymentMethod: "Cash on Delivery",
  total: 500,
  refundStatus: "refunded",
  refundSettledMinor: 50000,
  refundedMinor: 50000,
  refundMethod: "cash",
  refundProviderRefusedAt: "2026-12-01T10:00:00Z",
  refundFailed,
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  state: null,
});

const route = (payload: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) throw Object.assign(new Error("no case"), { response: { status: 404 } });
    if (String(url).includes("/help-request/")) return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    return { data: { order: payload } };
  });

const page = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

afterEach(cleanup);

it("prints no failure sentence on a cash order refused and then paid back", async () => {
  const payload = settledCashOrder(false);
  route(payload);
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByTestId("money-block")).toBeTruthy());

  // The whole claim: the sentence the settled arm is supposed to suppress is not on the page. (A
  // cash order's block is `silent` by construction, so there is no refund figure here to print
  // either - the sentence is the only thing this case is about.)
  expect(page()).not.toContain(refundFailedLine(payload as any) ?? "an automatic attempt was made");
  expect(page()).toContain("Total Paid: 500.00 EGP (Cash on Delivery)");
});

it("prints it when the payload says the refund failed, which is the control", async () => {
  // What the page did with the old payload: the flag is the page's only input, and it printed the
  // sentence over a settled refund. This case exists so the one above cannot pass by the page having
  // stopped printing the sentence at all.
  const payload = settledCashOrder(true);
  route(payload);
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByTestId("money-block")).toBeTruthy());

  expect(page()).toContain(refundFailedLine(payload as any) ?? "");
});
