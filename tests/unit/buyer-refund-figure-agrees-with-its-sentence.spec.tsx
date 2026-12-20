/**
 * @jest-environment jsdom
 */
// The money block's figure and the sentence above it are read together, so they are chosen from
// one fact. Two arms broke that:
//
// - a `manual` row - money a person still has to pay - printed "Refunded 80.00 EGP" two lines above
//   "The money is still owed to you. Our team pays these back by hand...". The hand-paid flag only
//   covers the rows a payout row was recorded for, so the label took its `Refunded` arm while the
//   sentence took the owed one. Nothing was lagging and no provider was unread: the row says what
//   it is, which is what makes this the strongest form of the defect rather than the weakest.
// - a `pending` row printed "Refunded 80.00 EGP" over "We have not been able to confirm this
//   refund yet...". The figure came from the fold's committed amount - what the buyer was told they
//   would get - and the settled column, the only record of money that actually moved, held nothing.
//
// The label now reads from the same facts the sentence does: a row a person owes says "Refund owed"
// whether or not a payout exists yet, a figure taken from the fold on an unconfirmed refund says
// "Not confirmed back", and a figure the settled column holds keeps "Refunded" because that money
// moved.
//
// The last case is the pair itself rather than either half: for each arm, the label the block
// prints and the sentence beside it are asserted together, so a later change that moves one without
// the other reds here rather than reaching a buyer.
//
// One arm is not fixed here. When the settled column holds a figure the status has not caught up
// with, the label now says "Refunded" because that money moved, and the sentence above it still
// says the refund could not be confirmed. That half lives in `refundLineFor` and is its own row; the
// third case pins the label's side of it and says so, rather than pretending the pair agrees there.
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
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { PAYMENT_FIGURE_LABEL, paymentFiguresOf } from "../../packages/utils/payment-copy";

const row = (over: Record<string, any> = {}, state: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Cancelled",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 80,
  refundStatus: "pending",
  refundedMinor: 8000,
  refundSettledMinor: 0,
  refundMethod: null,
  cancelledBy: "seller",
  cancelledCause: "intent_cancelled",
  cancelledRefunded: null,
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  state: {
    status: "Cancelled",
    deliveryStatus: "Placed",
    moneyState: "refund_pending",
    headline: "cancelled",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 8000,
    unknownKinds: [],
    ...state,
  },
  ...over,
});

const route = (payload: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) throw Object.assign(new Error("no case"), { response: { status: 404 } });
    if (String(url).includes("/help-request/")) return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    return { data: { order: payload } };
  });

const money = (): string[] =>
  Array.from(screen.getByTestId("money-block").querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

const status = (): string =>
  Array.from(screen.getByTestId("status-block").querySelectorAll("p"))
    .map((p) => (p.textContent ?? "").replace(/\s+/g, " ").trim())
    .join(" ");

/** The whole card's words: the owed sentence renders inside the money block, the pending one above it. */
const card = (): string => (document.body.textContent ?? "").replace(/\s+/g, " ");

afterEach(cleanup);

it("names money a person owes as owed, on a row with no payout recorded yet", async () => {
  route(row({ refundStatus: "manual" }, { moneyState: "refund_manual" }));
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(money()).toContain(`${PAYMENT_FIGURE_LABEL.refundOwed} 80.00 EGP`);
  // The sentence is the owed one - it renders in the status block on this fold state - and the
  // block may not say the money came back beside it.
  expect(card()).toContain("The money is still owed to you");
  expect(money().some((line) => line.startsWith(`${PAYMENT_FIGURE_LABEL.refunded} `))).toBe(false);
});

it("does not call an unconfirmed refund refunded when the figure is the commitment", async () => {
  route(row());
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(status()).toContain("We have not been able to confirm this refund yet");
  expect(money()).toContain(`${PAYMENT_FIGURE_LABEL.notConfirmedBack} 80.00 EGP`);
  expect(money().some((line) => line.startsWith(`${PAYMENT_FIGURE_LABEL.refunded} `))).toBe(false);
});

it("keeps the settled word where the settled column holds the money that moved", async () => {
  // The scope of the change: the column is the only record of money that actually came back, and a
  // row it holds a figure for keeps "Refunded" even while the status still reads pending. Only the
  // label is asserted here: the sentence on this row still reads "We have not been able to confirm
  // this refund yet", which is the sentence's half of the same question and is not in this cut.
  route(row({ refundSettledMinor: 8000 }));
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(money()).toContain(`${PAYMENT_FIGURE_LABEL.refunded} 80.00 EGP`);
  expect(money().some((line) => line.startsWith(`${PAYMENT_FIGURE_LABEL.notConfirmedBack} `))).toBe(false);
});

it("does not take the fold's figure for the row's commitment", () => {
  // The path this cut first broke. `paymentFiguresOf` is documented to take a fold state with no row
  // column, and there `state.refundedMinor` is money that MOVED - `order-refund-record.ts:21-25` says
  // so, and the parameter docs call the row's column the money that actually came back and the fold's
  // figure its fallback. Reading that figure as a commitment told the buyer "Refund owed" or "Not
  // confirmed back" about money the fold records as already back, which is the same defect as
  // "Refunded" over "still owed", mirrored. Both new arms are gated on the row's own column; these two
  // calls have no such column and keep the settled word.
  const figures = (rows: { label: string; value: string }[]) =>
    rows.map((row) => `${row.label}: ${row.value}`);

  expect(
    figures(paymentFiguresOf({ state: { moneyState: "refund_pending", refundedMinor: 15000 }, totalMajor: 5000, moneyArrived: true })),
  ).toEqual(["Order total: 5,000.00 EGP", "Refunded: 150.00 EGP", "Not yet back: 4,850.00 EGP"]);

  expect(
    figures(paymentFiguresOf({ state: { moneyState: "refund_manual", refundedMinor: 15000 }, totalMajor: 5000, moneyArrived: true })),
  ).toEqual(["Order total: 5,000.00 EGP", "Refunded: 150.00 EGP", "Not yet back: 4,850.00 EGP"]);
});

it("agrees with its sentence on every arm where both halves read the same fact", async () => {
  // The settled-under-a-lagging-status row is deliberately absent: its label and its sentence still
  // disagree, and pinning that disagreement here would read as the intended contract. The third case
  // holds the label's side of it.
  const arms = [
    { name: "owed by hand", payload: row({ refundStatus: "manual" }, { moneyState: "refund_manual" }), label: PAYMENT_FIGURE_LABEL.refundOwed, sentence: "The money is still owed to you" },
    { name: "unconfirmed", payload: row(), label: PAYMENT_FIGURE_LABEL.notConfirmedBack, sentence: "We have not been able to confirm this refund yet" },
    { name: "came back", payload: row({ refundStatus: "refunded", refundSettledMinor: 8000 }, { moneyState: "refunded" }), label: PAYMENT_FIGURE_LABEL.refunded, sentence: "The refund is complete" },
  ];
  for (const arm of arms) {
    route(arm.payload);
    render(<OrderPage />);
    await screen.findByTestId("status-block");
    const lines = money();
    // The label this arm should carry, and no other label on the row saying the opposite.
    expect({ arm: arm.name, label: lines.some((line) => line.startsWith(`${arm.label} `)) }).toEqual({ arm: arm.name, label: true });
    expect({ arm: arm.name, sentence: card().includes(arm.sentence) }).toEqual({ arm: arm.name, sentence: true });
    // No other refund word on the row: "Order total" is the cost figure and belongs there, so the
    // check is over the three words that describe the refund itself.
    const refundWords = [
      PAYMENT_FIGURE_LABEL.refunded,
      PAYMENT_FIGURE_LABEL.refundOwed,
      PAYMENT_FIGURE_LABEL.notConfirmedBack,
    ].filter((label) => label !== arm.label);
    expect({ arm: arm.name, others: lines.filter((line) => refundWords.some((label) => line.startsWith(`${label} `))) }).toEqual({ arm: arm.name, others: [] });
    cleanup();
  }
});
