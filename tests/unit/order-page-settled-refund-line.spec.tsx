/**
 * @jest-environment jsdom
 */
// The buyer's order page when the money came back and no status says so.
//
// Driven through the real page rather than the resolver, because the defect was on
// the screen: a row whose settled figure reached its total with no refund status
// printed "Paid", a total, and no money line at all, and a row that did carry
// manual_pending printed the still-owed sentence above the full amount coming back.
//
// The sentence asserted here is the copy module's own refunded line, imported rather
// than typed, because the point of the cut is that the page renders existing copy for
// this shape rather than inventing a fourth wording.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: mockOrderId }),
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
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { refundLineFor } from "../../packages/utils/refund-copy";

const REFUNDED = refundLineFor("refunded", "card", { moneyBack: true });
const STILL_OWED = refundLineFor("manual_pending");

// Paid, online, 500 EGP, all of it settled back, and nothing naming the refund.
const settled = (extra: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  refundSettledMinor: 50000,
  refundStatus: null,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  ...extra,
});

const route = (order: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });

afterEach(cleanup);

it("tells the buyer their money came back when no status names it", async () => {
  route(settled());

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(REFUNDED)).toBeTruthy());
  expect(screen.getByText(/Refund:/)).toBeTruthy();
});

// Re-pinned 15 Dec, and the rule this case used to hold is now the other way round.
//
// It was written for the row that held `manual_pending` beside the marker at its total, where the
// sentence and the figure said opposite things about the same money. The answer then was that the
// figure outranks the status. The answer now is that the window outranks the figure: on a
// `manual_pending` row the settled figure is the amount a person has yet to pay, not money that
// moved, so this row is owed and both lines have to say so. What the old pin protected - a row whose
// column is stale and whose money really did come back - is a shape nothing in the tree writes, and
// the window is the only fact on the row that names who owes whom.
it("prints the owed sentence, not the settled one, on a manual_pending row with a figure at its total", async () => {
  route(settled({ refundStatus: "manual_pending" }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(STILL_OWED)).toBeTruthy());
  expect(screen.queryByText(REFUNDED)).toBeNull();
  // The label and the figure are separate spans, so they are asserted separately.
  expect(screen.getByText("Refund owed")).toBeTruthy();
  // Two 500s on the page now - the order total and the amount owed - which is the point: the block
  // says the whole order is owed, not that it came back.
  expect(screen.getAllByText("500 EGP").length).toBe(2);
});

it("says nothing about a refund on a cash order with money recorded on the row", async () => {
  // Nothing went through the platform: a cancel path writes manual_pending for cash
  // the seller is holding, and a statement promise over it would be about money the
  // buyer never sent.
  route(
    settled({
      status: "Cancelled",
      paymentMethod: "Cash on Delivery",
      refundStatus: "manual_pending",
    }),
  );

  render(<OrderPage />);

  // Two matches on a cash row now: the method line and the total line. The wait is for the
  // block, not for one of them.
  await waitFor(() => expect(screen.getAllByText(/Cash on Delivery|Total Paid|Order total/).length).toBeGreaterThan(0));
  expect(screen.queryByText(REFUNDED)).toBeNull();
  expect(screen.queryByText(/5 to 10 business days/)).toBeNull();
});
