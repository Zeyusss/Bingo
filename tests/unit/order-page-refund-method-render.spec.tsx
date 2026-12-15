/**
 * @jest-environment jsdom
 */
// The buyer's order page after a declined card attempt.
//
// The webhook records the decline on the order and, before this, nothing showed
// it: the page printed the order status and a total and left the buyer to work
// out why nothing had been paid. This drives the real page with a declined order
// and looks at the screen.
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

const CASH_LINE =
  "The money has been paid back to you by our team rather than through your payment method.";
const FAILED_LINE = "The automatic refund did not go through.";

const order = (extra: Record<string, any>) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Cancelled",
  paymentMethod: "Credit Card",
  total: 200,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  ...extra,
});

afterEach(cleanup);

it("says the money was paid back by our team, and names no rail", async () => {
  // A hand payout: the case settled it in cash at a counter. The card sentence
  // sent the buyer to watch a statement for money already in their hand.
  getMock.mockResolvedValue({
    data: { order: order({ refundStatus: "refunded", refundMethod: "cash" }) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(new RegExp(CASH_LINE.slice(0, 30)))).toBeTruthy());
  expect(screen.queryByText(new RegExp("5 to 10 business days"))).toBeNull();
});

// Re-pinned 14 Dec, ruled: a refunded column with no figure behind it is the shape the third
// arm exists for - the money has moved and the row does not know how much - so the sentence says
// that instead of promising a window on a refund the record says is already done. This case used
// to expect /5 to 10 business days/, the processing sentence, which contradicted the column.
it("says a refund is recorded and cannot be confirmed, for a card refund with no figure", async () => {
  getMock.mockResolvedValue({
    data: { order: order({ refundStatus: "refunded", refundMethod: "card" }) },
  });

  render(<OrderPage />);

  await waitFor(() =>
    expect(screen.getByText(/cannot confirm it has reached your payment method yet/)).toBeTruthy(),
  );
  expect(screen.queryByText(new RegExp(CASH_LINE.slice(0, 30)))).toBeNull();
});

it("says a failed automatic refund failed, instead of showing a paid order and nothing", async () => {
  // The case's provider refund failed: the order still reads Paid with no refund
  // status, so this line is the only thing that can tell the buyer.
  getMock.mockResolvedValue({
    data: { order: order({ status: "Paid", refundStatus: null, refundFailed: true }) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(new RegExp(FAILED_LINE))).toBeTruthy());
  expect(screen.queryByText(new RegExp("5 to 10 business days"))).toBeNull();
});

// The column branch, not the fold. An order with no log yet - an older row, or a writer that set
// refundStatus without writing the event - is described by its own column through refundLine(), and
// a card order whose column reads manual_pending lands there. That path is live, so the sentence it
// prints is live: it is the same hand payout as any other, and a card-specific arm here once told
// the buyer their money goes back to the card and appears on a statement. Nothing on this path
// credits a card. This case reds if such an arm is ever added back, and it reds if the branch falls
// through to the provider-in-flight sentence instead of the hand one.
it("prints the hand-payout sentence for a card order whose column says manual_pending, with no log", async () => {
  getMock.mockResolvedValue({
    data: { order: order({ refundStatus: "manual_pending" }) },
  });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/The money is still owed to you/)).toBeTruthy());
  // Two separate claims: the hand sentence is the line, and nothing on the screen promises a
  // statement or a card for this state.
  expect(screen.getByText(/Our team pays these back by hand/)).toBeTruthy();
  expect(screen.queryByText(/statement/i)).toBeNull();
  expect(screen.queryByText(/your card/i)).toBeNull();
  expect(screen.queryByText(/We have not been able to confirm this refund yet/)).toBeNull();
});
