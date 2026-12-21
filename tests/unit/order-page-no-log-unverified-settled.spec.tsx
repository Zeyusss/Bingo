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
import { render, screen, cleanup } from "@testing-library/react";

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
  // The cost line reads "Total Paid:", and this case used to assert the opposite. The old block kept
  // its own version of that question - it relabelled the total to "Order total" the moment a figure
  // said money came back - while `orderTotalLabel` answers the other way, from the same fact: a
  // refund is proof the order took money, so its total reads "Total Paid:" whatever the status
  // column says now. #2125 moved the question into the module, and this case now pins the module's
  // answer rather than the block's old second rule.
  expect(money.some((line) => line.startsWith("Total Paid: 500.00 EGP"))).toBe(true);
  expect(money.some((line) => line.startsWith("Order total"))).toBe(false);
  // And the arithmetic difference is not printed at all, under any label: "Not confirmed back" is
  // retired with the rest of the label family, "Remaining" is retired because it promised money the
  // row does not record, and this row records no obligation to return the rest, so "Still with the
  // shop" - the word that survives - has nothing to print either.
  expect(money.some((line) => line.startsWith("Not confirmed back"))).toBe(false);
  expect(money.some((line) => line.startsWith("Remaining"))).toBe(false);
  expect(money.some((line) => line.startsWith("Still with the shop"))).toBe(false);
  expect(money.some((line) => line.includes("300"))).toBe(false);
});

it("leaves an unverified row with no settled figure alone", async () => {
  route(payload({ refundSettledMinor: 0, refundedMinor: 0 }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const money = lines("money-block");
  console.log("NO-MARKER money:", JSON.stringify(money));

  // Nothing moved, so nothing may be printed as returned - and nothing may be derived either. This
  // case used to assert "Not confirmed back 500.00 EGP": a label the design removed, over a figure
  // no column records, on a row whose sentence already says the provider could not be read. The
  // restored truth is that the block prints no refund figure at all here, and the sentence carries
  // the state. The cost line is the only paragraph that may carry money.
  expect(money.some((line) => line.startsWith("Refunded"))).toBe(false);
  expect(money.some((line) => line.startsWith("Not confirmed back"))).toBe(false);
  expect(money.some((line) => line.startsWith("Still with the shop"))).toBe(false);
  expect(money.filter((line) => /[0-9]\.[0-9]{2} EGP/.test(line))).toEqual([
    "Total Paid: 500.00 EGP (Credit Card)",
  ]);
  expect(money.join(" ")).toContain("We could not reach your payment provider");
});

it("leaves a readable status on the same shape alone", async () => {
  route(payload({ refundStatus: "refunded" }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  const money = lines("money-block");
  console.log("READABLE money:", JSON.stringify(money));
  console.log("READABLE status:", JSON.stringify(lines("status-block")));

  // The control, and it now sees something this file's first version did not: on a readable row the
  // recorded figure prints as returned, and the remainder prints under "Still with the shop" because
  // the row records no obligation to return it - the buyer kept the rest of the goods. The old
  // expectation ("no Refunded line, no figure") was written when the block suppressed the recorded
  // figure on every status row and called the remainder "Remaining"; both of those are gone.
  expect(money).toContain("Refunded 200.00 EGP");
  // No remainder: the row records no obligation to return the rest, and the line prints only for a
  // debt the row records - on both arms.
  expect(money.some((line) => line.startsWith("Still with the shop"))).toBe(false);
  expect(money.some((line) => line.startsWith("Remaining"))).toBe(false);
  expect(money.some((line) => line.startsWith("Not confirmed back"))).toBe(false);
  expect(money.some((line) => line.startsWith("Refund owed"))).toBe(false);
  // The two figures are on the lines and nowhere else: the sentence under them is the view's state
  // form, which names no figure. The old assertion looked for "200.00 EGP of 500.00 EGP" - the shape
  // the block replaced, where one sentence carried both numbers and the lines carried none.
  expect(money).toContain("Total Paid: 500.00 EGP (Credit Card)");
  expect(money.some((line) => /EGP of .*EGP/.test(line))).toBe(false);
});
