/**
 * @jest-environment jsdom
 */
// A no-log card order whose row records money that moved and whose status says the provider could
// not be read for the rest. The block printed the order total and then total-minus-settled under
// "Not confirmed back" - a figure nobody recorded, labelled as though a refund of that size existed
// and was unconfirmed - while the money the row does record went unprinted. What the row records is
// the settled marker, written from amounts a provider answer or a recorded payout says moved, so it
// is evidence money was sent and not a commitment.
//
// The two controls are separate cases: an unverified row with no settled figure keeps its whole
// remainder, and a readable status keeps its own shape. A fix for the first that moved either is
// the same defect pointed the other way.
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

const payload = (over: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: "unverified",
  refundSettledMinor: 20000,
  refundedMinor: 20000,
  refundAttempts: 3,
  refundMethod: "card",
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  // No log: this is the legacy shape, and the row's own columns are all the page has.
  state: null,
  ...over,
});

const route = (p: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) throw Object.assign(new Error("no case"), { response: { status: 404 } });
    if (String(url).includes("/help-request/")) return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    return { data: { order: p } };
  });

const lines = (testId: string): string[] =>
  Array.from(screen.getByTestId(testId).querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

afterEach(cleanup);

it("prints the settled figure the row records, and no arithmetic remainder", async () => {
  route(payload());
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const money = lines("money-block");
  console.log("MIXED money:", JSON.stringify(money));
  console.log("MIXED status:", JSON.stringify(lines("status-block")));

  // The money the row records, named as returned.
  expect(money).toContain("Refunded 200.00 EGP");
  // The order total, not "Total Paid": the cost line moved because a figure says money came back.
  expect(money.some((line) => line.startsWith("Order total 500.00 EGP"))).toBe(true);
  // And the arithmetic difference is not printed at all, under any label.
  expect(money.some((line) => line.startsWith("Not confirmed back"))).toBe(false);
  expect(money.some((line) => line.startsWith("Remaining"))).toBe(false);
  expect(money.some((line) => line.includes("300"))).toBe(false);
});

it("leaves an unverified row with no settled figure alone", async () => {
  route(payload({ refundSettledMinor: 0, refundedMinor: 0 }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const money = lines("money-block");
  console.log("NO-MARKER money:", JSON.stringify(money));

  // Nothing moved, so nothing may be printed as returned, and the whole order is the figure the
  // row cannot confirm.
  expect(money.some((line) => line.startsWith("Refunded"))).toBe(false);
  expect(money).toContain("Not confirmed back 500.00 EGP");
});

it("leaves a readable status on the same shape alone", async () => {
  route(payload({ refundStatus: "refunded" }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const money = lines("money-block");
  console.log("READABLE money:", JSON.stringify(money));
  console.log("READABLE status:", JSON.stringify(lines("status-block")));

  // Unchanged from before this cut: the readable row's sentence carries the figures, so the money
  // block does not repeat them - and it never printed an arithmetic remainder under a refund label.
  expect(money.some((line) => line.startsWith("Refunded"))).toBe(false);
  expect(money.some((line) => line.startsWith("Not confirmed back"))).toBe(false);
  expect(lines("status-block").concat(money).some((line) => line.includes("200.00 EGP of 500.00 EGP"))).toBe(true);
});
