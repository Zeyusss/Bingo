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
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";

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
import { PART_REFUND_STATE_SENTENCE } from "../../packages/utils/refund-copy";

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

const PARTIAL = "150 EGP of 500 EGP has been refunded.";
// The line under it. "Can take" is a possibility, so it holds whether the money lands
// in an hour or in a week - the sentence above it must not claim the money is visible.
const NOTE =
  "It can take 5 to 10 business days to appear in your bank or wallet, depending on your provider.";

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

  // The sentence is the view's state form now, and the figures it used to name in words are the
  // block's own lines: "Refunded 150 EGP" beside the total.
  await waitFor(() => expect(screen.getByText(PART_REFUND_STATE_SENTENCE)).toBeTruthy());
  expect(within(screen.getByTestId("money-block")).getByText("Refunded")).toBeTruthy();
  expect(within(screen.getByTestId("money-block")).getByText("150 EGP")).toBeTruthy();
  // The line under it, in the same words: the settled figure is the provider's
  // settlement, and a card refund takes days to show in an account.
  expect(screen.getByText(NOTE)).toBeTruthy();
  // The sentence does not say the money is already in the buyer's account: it says the
  // refund was made. A buyer told "returned to you" checks a balance that has not moved.
  expect(screen.queryByText(/returned to you/i)).toBeNull();
  expect(screen.queryByText(/is back in your account/i)).toBeNull();
  // The total is what they paid, not what is left: the two figures together are the
  // answer, and rewriting the total would hide the payment.
  expect(screen.getByText("Total Paid:")).toBeTruthy();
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

  // The "X of Y has been refunded" sentence is what this row does not get: the whole order is
  // not part of itself. The label is "Total Paid:" and not "Order total:", which reverses the
  // 12 Dec reading: the label answers "did this order ever take money", the answer is yes, and
  // the line under it says what came back. That rule is `orderTotalLabel`'s, and this block reads
  // it rather than keeping a second one.
  await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
  expect(screen.getByText("Refunded")).toBeTruthy();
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

it("says how much came back when the status says refunded over a part", async () => {
  // Ruled 12 Dec: the sentence and the money block's label read the same figure. A status
  // saying "refunded" over a settled figure of 150 of 500 used to print the whole-order
  // sentence beside a block keeping "Total Paid 500.00 EGP", and the buyer could not tell
  // whether 150 or 500 left the shop. This case pinned that shape as correct; it now pins the
  // opposite, which is the ruling.
  route({ ...partlyRefunded, refundStatus: "refunded" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  expect(screen.getByText(PART_REFUND_STATE_SENTENCE)).toBeTruthy();
  expect(within(screen.getByTestId("money-block")).getByText("Refunded")).toBeTruthy();
});

it("says nothing when no money has moved", async () => {
  route({ ...partlyRefunded, refundSettledMinor: 0 });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
});

// A payload with no total cannot support "X of Y": the sentence would read "150 EGP of
// 0 EGP has been refunded". total is in the buyer's projection today, so this is a guard,
// not a live shape.
it("says nothing when the order has no total to quote", async () => {
  route({ ...partlyRefunded, total: 0 });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
  expect(screen.queryByText(/has been refunded/)).toBeNull();
});

it("says nothing about a cash order, whose money never went online", async () => {
  route({ ...partlyRefunded, paymentMethod: "Cash on delivery" });

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText("Total Paid:")).toBeTruthy());
  expect(screen.queryByText(PARTIAL)).toBeNull();
});

it.each([
  [15000, PART_REFUND_STATE_SENTENCE],
  [50000, "500 EGP has been refunded."],
])("gives a refused case one money line when %i minor units settled", async (refundSettledMinor, sentence) => {
  route(
    {
      ...partlyRefunded,
      refundSettledMinor,
      caseDecision: { outcome: "no_refund", decidedAt: "2026-12-05T10:00:00Z" },
      ...(refundSettledMinor === 50000 ? {
        state: {
          status: "Paid", headline: "delivered", deliveryStatus: "Delivered",
          moneyState: "refunded", paymentTerms: "prepaid", refundedMinor: 50000, unknownKinds: [],
        },
      } : {}),
    },
    { id: "case-1", status: "decided" },
  );

  render(<OrderPage />);

  await waitFor(() => {
    const money = within(screen.getByTestId("money-block"));
    expect({
      amount: money.queryByText(sentence)?.textContent ?? null,
      refusal: money.queryByText(/no refund is due/i)?.textContent ?? null,
      decisionHeading: money.queryByText("Case decision:")?.textContent ?? null,
      refundLines: screen.queryAllByText("Refund:").length,
      waitingNote: screen.queryByText(/business days/i)?.textContent ?? null,
    }).toEqual({ amount: sentence, refusal: null, decisionHeading: null, refundLines: 1, waitingNote: null });
  });
  expect(refundWordsFor({
    ...partlyRefunded,
    refundSettledMinor,
    caseDecision: { outcome: "no_refund" },
  })).toBe(refundSettledMinor < 50000 ? partialRefundLabel : "Refund issued");
});

it("does not print the fold's refund line beside the confirmed amount that replaced a refusal", async () => {
  route({
    ...partlyRefunded,
    refundFailed: true,
    caseDecision: { outcome: "no_refund" },
    state: {
      status: "Paid", headline: "delivered", deliveryStatus: "Delivered",
      moneyState: "partly_refunded", paymentTerms: "prepaid", refundedMinor: 10000, unknownKinds: [],
    },
  });

  render(<OrderPage />);

  await waitFor(() => {
    const money = within(screen.getByTestId("money-block"));
    const status = within(screen.getByTestId("status-block"));
    expect({
      amount: money.queryByText(PART_REFUND_STATE_SENTENCE)?.textContent ?? null,
      headings: money.queryAllByText(/^(Refund|Case decision):$/).map((el) => el.textContent),
      staleFoldAmount: status.queryByText(/100 EGP of 500 EGP/i),
      waitingNote: screen.queryByText(/business days/i),
    }).toEqual({ amount: PART_REFUND_STATE_SENTENCE, headings: ["Refund:"], staleFoldAmount: null, waitingNote: null });
  });
});

// The list rows: a buyer who sees the refund on the order page and "Paid" on the list
// has been told two things about one payment by the same shop.
it("gives the list the same fact, as a label", () => {
  expect(refundWordsFor(partlyRefunded as any)).toBe(partialRefundLabel);
  // The figure that moved outranks the status, on the list as on the page (ruled 12 Dec): a row
  // reading "refunded" over a settled figure short of the total is a part, and the list must
  // not call it a whole refund while the order page says how much came back.
  expect(refundWordsFor({ ...partlyRefunded, refundStatus: "refunded" } as any)).toBe(partialRefundLabel);
  // A status saying the money came back over no figure at all keeps the state's word.
  expect(refundWordsFor({ ...partlyRefunded, refundStatus: "refunded", refundSettledMinor: 0 } as any)).toBe(
    "Refund issued",
  );
  // The list reads the row alone, so a log that recorded the whole refund while the row's
  // figure lags at a part labels it "Partially refunded" where it used to say "Refund issued".
  // The page cannot contradict itself here (the partial sentence is suppressed when the log
  // carries the money fact), so the exposure is the list label, and it is pinned.
  expect(
    refundWordsFor({ ...partlyRefunded, refundStatus: "refunded", state: { moneyState: "refunded" } } as any),
  ).toBe(partialRefundLabel);
  // A paid order with nothing back stays silent.
  expect(refundWordsFor({ ...partlyRefunded, refundSettledMinor: 0 } as any)).toBeNull();
});
