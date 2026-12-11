/**
 * @jest-environment jsdom
 */
// The buyer's order page when part of the money came back.
//
// A partial refund leaves the order reading Paid with no refund status: the provider
// returned part of the money and the rest of the order stands. Every one of the seven
// refund sentences is a whole-order word, so the page printed a total and said nothing
// about the money that had already gone back - the buyer's only record of it was their
// own statement. These cases pin the sentence that fills that gap, and pin that it does
// not appear beside a state that already describes the refund.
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
import { partialRefundLabel, refundWordsFor } from "../../apps/user-ui/src/shared/refund-status";

// Paid, online, 500 EGP, with 150 EGP of it already back: the shape a partial refund
// leaves on the order row.
const partlyRefunded = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  refundSettledMinor: 15000,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
};

const PARTIAL = "150 EGP of the 500 EGP you paid has been refunded. The remaining 350 EGP is still applied to this order.";
// The line under it. "Can take" is a possibility, so it holds whether the money lands
// in an hour or in a week - the sentence above it must not claim the money is visible.
// "That", not "It": the sentence above it names the amount, and on a page where the
// order's total is the biggest number in sight a floating pronoun lets a reader attach the
// timing to the whole order rather than to the part that came back.
const NOTE =
  "It can take 5 to 10 business days for the refunded amount to appear in your bank or wallet, depending on your provider.";

const route = (order: any, caseRow: any | "missing" = "missing") =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      if (caseRow === "missing") {
        throw Object.assign(new Error("no case"), { response: { status: 404 } });
      }
      return { data: { case: caseRow } };
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });

afterEach(cleanup);

it("tells the buyer how much of a paid order came back, and how much they paid", async () => {
  route(partlyRefunded);

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(PARTIAL)).toBeTruthy());
  // The line under it, in the same words: the settled figure is the provider's
  // settlement, and a card refund takes days to show in an account.
  expect(screen.getByText(NOTE)).toBeTruthy();
  // The sentence does not say the money is already in the buyer's account: it says the
  // refund was made. A buyer told "returned to you" checks a balance that has not moved.
  expect(screen.queryByText(/returned to you/i)).toBeNull();
  expect(screen.queryByText(/is back in your account/i)).toBeNull();
  // The total is what they paid, not what is left: the two figures together are the
  // answer, and rewriting the total would hide the payment.
  expect(screen.getByText("Total Paid")).toBeTruthy();
  expect(screen.getByText("500 EGP")).toBeTruthy();
  // It does not claim the order ended: the rest of it still stands.
  expect(screen.queryByText(/cancelled/i)).toBeNull();
  // Nothing about goods going back to the shop.
  expect(screen.queryByText(/return your|send .*back|shipped back/i)).toBeNull();
});

// The whole order is not part of itself. The allocation path promotes such an order to
// "refunded" itself when it recorded the figure (orders.ts:2559-2582), so the row that
// reaches here is the marker-only allocation, whose figure belongs to a case and whose
// status the writer leaves to it. Until that row has a sentence of its own, it gets
// nothing rather than "500 EGP of 500 EGP has been refunded".
it("says nothing when the settled figure is the whole order", async () => {
  route({ ...partlyRefunded, refundSettledMinor: 50000 });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid")).toBeTruthy());
  expect(screen.queryByText(/has been refunded/)).toBeNull();
});

it("keeps the state's own sentence when the order carries a refund status", async () => {
  route({ ...partlyRefunded, refundStatus: "pending" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  // One refund line, the state's: a settled figure beside "still being processed"
  // would be two stories about one refund.
  expect(screen.queryByText(PARTIAL)).toBeNull();
});

it("prints the figure against the total when the status says refunded and the figure is short", async () => {
  // The status claims money came back, so the amount is part of its claim: 150 of 500 is
  // not the whole order, and the sentence says so. This row used to print "Refund issued"
  // and a sentence about the money having been issued, over a figure the payload carried.
  route({ ...partlyRefunded, refundStatus: "refunded" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(PARTIAL)).toBeTruthy();
  expect(screen.getByText(NOTE)).toBeTruthy();
});

it("keeps the whole-order sentence for a figure that reaches the total", async () => {
  route({ ...partlyRefunded, refundStatus: "refunded", refundSettledMinor: 50000 });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.queryByText(PARTIAL)).toBeNull();
  expect(screen.getByText(/has been issued to your payment method/)).toBeTruthy();
});

it("says nothing when no money has moved", async () => {
  route({ ...partlyRefunded, refundSettledMinor: 0 });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid")).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
});

// A payload with no total cannot support "X of Y": the sentence would read "150 EGP of
// 0 EGP has been refunded". total is in the buyer's projection today, so this is a guard,
// not a live shape.
it("says nothing when the order has no total to quote", async () => {
  route({ ...partlyRefunded, total: 0 });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid")).toBeTruthy());
  expect(screen.queryByText(/has been refunded/)).toBeNull();
});

it("says nothing about a cash order, whose money never went online", async () => {
  route({ ...partlyRefunded, paymentMethod: "Cash on delivery" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid")).toBeTruthy());
  expect(screen.queryByText(PARTIAL)).toBeNull();
});

it("leaves a refused case's answer as the row's only money line", async () => {
  route(
    { ...partlyRefunded, caseDecision: { outcome: "no_refund", decidedAt: "2026-12-05T10:00:00Z" } },
    { id: "case-1", status: "decided" },
  );

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Case decision:/)).toBeTruthy());
  expect(screen.queryByText(PARTIAL)).toBeNull();
});

// The list rows: a buyer who sees the refund on the order page and "Paid" on the list
// has been told two things about one payment by the same shop.
it("gives the list the same fact, as a label", () => {
  expect(refundWordsFor(partlyRefunded as any)).toBe(partialRefundLabel);
  // A partial figure under a status that says refunded is still a part, so the list says
  // part. It used to say "Refund issued" - the whole-order word for a partial refund, on the
  // row whose detail page was printing the two figures.
  expect(refundWordsFor({ ...partlyRefunded, refundStatus: "refunded" } as any)).toBe(partialRefundLabel);
  // The whole-order word belongs to the row whose figure reaches the total.
  expect(
    refundWordsFor({ ...partlyRefunded, refundStatus: "refunded", refundSettledMinor: 50000 } as any),
  ).toBe("Refund issued");
  expect(refundWordsFor({ ...partlyRefunded, refundSettledMinor: 0 } as any)).toBeNull();
});
