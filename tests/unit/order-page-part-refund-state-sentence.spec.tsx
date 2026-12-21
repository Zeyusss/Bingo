/**
 * @jest-environment jsdom
 */
// Row 2271: one fact in two vocabularies on one screen. The buyer's status block said
// "30.00 EGP of 80.00 EGP has been refunded." while the money block under it printed the same
// two figures as Refunded and Remaining.
//
// The reader now answers both forms for a partial refund: the sentence with the figures, which
// every surface without a money block keeps, and a state-only sentence, which this page takes
// because it prints the figures itself. The cases below pin both ends - the page says the state
// and the block says the numbers, and a payload that carries only the sentence still gets the
// sentence.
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
import {
  PART_REFUND_HAND_STATE_SENTENCE,
  PART_REFUND_STATE_SENTENCE,
  partialRefundSentence,
} from "../../packages/utils/refund-copy";
import { orderHeadlineForScreen } from "../../packages/utils/order-headline";
import { refundViewOf } from "../../packages/utils/refund-status";

const FIGURES_SENTENCE = partialRefundSentence("30.00 EGP", "80.00 EGP");

const row = (extra: any = {}) => ({
  id: mockOrderId,
  status: "Paid",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 80,
  refundStatus: "refunded",
  refundedMinor: 3000,
  refundSettledMinor: 3000,
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  state: {
    status: "Paid",
    deliveryStatus: "Placed",
    moneyState: "partly_refunded",
    headline: "placed",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 3000,
    unknownKinds: [],
  },
  ...extra,
});

const route = (payload: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) throw Object.assign(new Error("no case"), { response: { status: 404 } });
    if (String(url).includes("/help-request/")) return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    return { data: { order: payload } };
  });

const paragraphs = (testId: string): string[] =>
  Array.from(screen.getByTestId(testId).querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

afterEach(cleanup);

it("the reader answers the state as well as the sentence, and the state carries no figure", () => {
  const view = refundViewOf({ ...row(), state: null } as any);
  expect(view.kind).toBe("partial");
  if (view.kind !== "partial") return;
  expect(view.stateLine).toBe(PART_REFUND_STATE_SENTENCE);
  expect(view.stateLine).not.toMatch(/EGP|\d/);
});

it("the headline carries both forms on a partial refund", () => {
  const headline = orderHeadlineForScreen(
    null,
    { total: 80, refundStatus: "refunded", refundedMinor: 3000, refundSettledMinor: 3000, paymentMethod: "card" } as any,
    {},
    { deliveryStatus: "Placed" },
  );
  expect(headline.sentence).toBe(FIGURES_SENTENCE);
  expect(headline.stateSentence).toBe(PART_REFUND_STATE_SENTENCE);
});

it("prints the state in the status block and the figures in the money block", async () => {
  route(row({ orderHeadline: { label: "Partially refunded", sentence: FIGURES_SENTENCE, buyerUpdate: true, stateSentence: PART_REFUND_STATE_SENTENCE } }));
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(screen.getByTestId("order-headline-sentence").textContent).toBe(PART_REFUND_STATE_SENTENCE);
  const money = paragraphs("money-block");
  expect(money).toContain("Refunded 30.00 EGP");
  // The remainder is not a line any more: the five-line order prints what came back and what a
  // person owes, and "Remaining" was the order-total difference under a third label for one
  // number. The order's total is on the cost line above it, so the arithmetic is still on screen.
  expect(money.some((line) => line.startsWith("Remaining"))).toBe(false);
  expect(money).toContain("Total Paid: 80.00 EGP (Credit Card)");
  expect(screen.getByTestId("status-block").textContent).not.toContain("30.00 EGP");
});

it("keeps the sentence on a payload that serves only the sentence", async () => {
  route(row({ orderHeadline: { label: "Partially refunded", sentence: FIGURES_SENTENCE, buyerUpdate: true } }));
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  expect(screen.getByTestId("order-headline-sentence").textContent).toBe(FIGURES_SENTENCE);
});

it("gives a hand-payout partial its own state line, because that money has not arrived", () => {
  // The hole the reviewer drove: this row is answered by the status arm, not the partial arm, so
  // it served the figures sentence with no state form at all. Its money block labels the figure
  // "Refund owed", so the state line cannot be the one that says the refund happened.
  const headline = orderHeadlineForScreen(
    null,
    { total: 80, refundStatus: "manual_pending", refundedMinor: 8000, refundSettledMinor: 3000, paymentMethod: "card" } as any,
    {},
    { deliveryStatus: "Placed" },
  );
  expect(headline.stateSentence).toBe(PART_REFUND_HAND_STATE_SENTENCE);
  // Two forms, not one sentence bent to cover both shapes.
  expect(headline.stateSentence).not.toBe(PART_REFUND_STATE_SENTENCE);
  expect(headline.stateSentence).not.toMatch(/EGP|\d/);
  // It may not claim the money arrived.
  expect(headline.stateSentence).not.toMatch(/has been refunded/i);
  // And the figures sentence is still what a list without the block would print.
  expect(headline.sentence).toMatch(/30\.00 EGP of the 80\.00 EGP order total has been refunded/);
});

it("keeps the cancellation as the status line and shows the refund below it", () => {
  // The cancelled arm serves the cause, not the money: the buyer reads the refund in the detail
  // line under it. A state sentence here would override that arrangement silently.
  const state = {
    status: "Cancelled",
    deliveryStatus: "Placed",
    moneyState: "partly_refunded",
    headline: "cancelled",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    refundedMinor: 3000,
    unknownKinds: [],
  };
  const headline = orderHeadlineForScreen(
    state as any,
    { total: 80, refundStatus: "refunded", refundedMinor: 3000, refundSettledMinor: 3000, paymentMethod: "card" } as any,
    { cancelledBy: "seller", cancelledCause: "intent_cancelled", cancelledRefunded: null },
    { deliveryStatus: "Placed" },
  );
  expect(headline.stateSentence).toBeUndefined();
  expect(headline.sentence).not.toMatch(/refunded/i);
  expect(headline.refundDetail?.sentence).toBe(FIGURES_SENTENCE);
});

it("drops the fold's figures line when the block prints the same figure", async () => {
  // The hand-payout row from the frame: the status line says the part is paid back by hand and the
  // block prints "Refund owed 30.00 EGP". The fold's own line restating 30.00 in the status block
  // made the row say the money had come back two lines above a figure saying it is owed.
  // 80.00 committed, 40.00 handed over: the block prints 40.00 owed, which is the same figure the
  // fold's line states came back - the only shape on this arm where the two can coincide, and the
  // shape the drop rule exists for. The row used to carry 30.00 settled, where the block printed the
  // settled figure as owed; after row 2890 it prints the commitment less it, so the two no longer
  // coincide by construction.
  route(row({
    refundStatus: "manual_pending", refundedMinor: 8000, refundSettledMinor: 4000, refundMethod: "cash",
    orderHeadline: {
      label: "Refund by hand",
      sentence: "40.00 EGP of the 80.00 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.",
      buyerUpdate: true,
      stateSentence: PART_REFUND_HAND_STATE_SENTENCE,
    },
  }));
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const status = screen.getByTestId("status-block").textContent || "";
  expect(status).toContain(PART_REFUND_HAND_STATE_SENTENCE);
  expect(status).not.toContain("40.00 EGP of 80.00 EGP has been refunded");
  expect(paragraphs("money-block")).toContain("Refund owed 40.00 EGP");
});

it("keeps a fold line that states a figure the block does not print", async () => {
  // The guard, driven: the fold says 20.00 came back and the row says 30.00 did. The block prints
  // the row's figure, so the fold's line is not a duplicate of anything on the screen and it stays
  // - a line is dropped only when the block prints the amount it states.
  route(row({
    refundStatus: null, refundedMinor: 3000, refundSettledMinor: 3000,
    orderHeadline: undefined,
    state: {
      status: "Paid", deliveryStatus: "Placed", moneyState: "partly_refunded", headline: "placed",
      paymentTerms: "prepaid", problemOpen: false, problemResolved: false, caseOpen: false,
      refundedMinor: 2000, unknownKinds: [],
    },
  }));
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const status = screen.getByTestId("status-block").textContent || "";
  expect(status).toMatch(/20\.00 EGP of 80\.00 EGP has been refunded/);
  expect(paragraphs("money-block")).toContain("Refunded 30.00 EGP");
});
