/**
 * @jest-environment jsdom
 */
// Row 2890: one screen, two figures for the money still owed.
//
// The buyer's cancelled order, rendered: the fold says "30.00 EGP of 80.00 EGP has been refunded",
// the money block printed "Refund owed 30.00 EGP" and the page's own finish line said "50.00 EGP of
// the 80.00 EGP is still to be paid to you". The 30.00 is the money that came back - it is what the
// sentence above the figures says came back - so the block was labelling money the buyer already had
// as money they were still owed, and the two owed figures on the screen disagreed by 20.00.
//
// The block now prints the commitment less what settled, which is the expression the finish line
// already used. Both figures are in the buyer's payload: `refundedMinor` is what a decision or a hand
// payout put on the order, `refundSettledMinor` is what actually reached the buyer
// (order service orders.ts:4354-4357, packages/utils/order-status.ts:458).
//
// What these cases cannot see: the label's wording, which is unchanged, and whether a real hand
// payout ever lands between the two figures. They pin the arithmetic on one screen and the fact that
// the screen states it once.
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
import { PART_REFUND_HAND_STATE_SENTENCE, REFUND_PENDING_SENTENCE } from "../../packages/utils/refund-copy";

// The row from the frame: 80.00 order, a hand payout that has paid 30.00 of it, cancelled.
const row = {
  id: mockOrderId,
  status: "Cancelled",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 80,
  refundStatus: "manual_pending",
  refundedMinor: 8000,
  refundSettledMinor: 3000,
  refundMethod: "cash",
  cancelledBy: "seller",
  cancelledCause: "intent_cancelled",
  cancelledRefunded: null,
  // The status block the frame carried: the fold's figures sentence, and the hand state line under
  // it. Both are true of this row - 30.00 has been paid back by hand, the rest has not.
  orderHeadline: {
    label: "Refund by hand",
    sentence:
      "30.00 EGP of the 80.00 EGP order total has been refunded. The rest of that total is still owed, and our team pays these back by hand.",
    buyerUpdate: true,
    stateSentence: PART_REFUND_HAND_STATE_SENTENCE,
  },
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  state: {
    status: "Cancelled",
    deliveryStatus: "Placed",
    moneyState: "partly_refunded",
    headline: "cancelled",
    paymentTerms: "prepaid",
    problemOpen: false,
    problemResolved: false,
    caseOpen: false,
    // The fold's `refundedMinor` sums SETTLED amounts, where the order column of the same name is
    // the reservation a manual path writes - so beside a 3000 settled column this is 3000. 8000 here
    // was a state no log produces, and it made the fold print the paid-back sentence on a row whose
    // money had not all gone back.
    refundedMinor: 3000,
    unknownKinds: [],
  },
};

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

it("prints what is still owed on the money block, not what came back", async () => {
  route(row);
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  // 80.00 committed less 30.00 settled. The pre-cut block printed the settled figure here.
  expect(money).toContain("Refund owed 50.00 EGP");
  expect(money).not.toContain("Refund owed 30.00 EGP");
});

it("states the owed figure once in the block, and the state's own hand sentence carries the promise", async () => {
  route(row);
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  const blockOwed = money
    .filter((line) => line.startsWith("Refund owed "))
    .map((line) => line.replace("Refund owed ", ""));
  expect(blockOwed).toHaveLength(1);
  expect(blockOwed[0]).toBe("50.00 EGP");

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  // The promise is the state's own sentence, and it carries no figure: the block's owed figure IS
  // that figure - committed less settled - so a second copy would state one number twice, four
  // lines apart. This is the fold's partial-hand sentence, not a finish line of the page's own.
  expect(page).toContain(PART_REFUND_HAND_STATE_SENTENCE);
  expect(page).not.toMatch(/We are finishing your refund/);
  // The settled figure is not printed as owed anywhere on the page, in any wording.
  expect(page).not.toContain("Refund owed 30.00 EGP");
  expect(page).not.toMatch(/owed[^.]{0,20}30\.00 EGP/);
});

it("keeps the pending caution, and lets the block state the figure rather than prose", async () => {
  // The other half of the rule: a pending refund with no hand payout has no "Refund owed" row, and
  // the state has something true to say about the money - that it is not confirmed. That sentence
  // stays, and it is the only statement about the refund: the block prints no outstanding figure
  // on a provider row, which is the design's line 3 scoped to the hand window.
  route({
    ...row,
    refundStatus: "pending",
    refundedMinor: 8000,
    refundSettledMinor: 0,
    orderHeadline: undefined,
    state: { ...row.state, moneyState: "refund_pending", refundedMinor: 0 },
  });
  render(<OrderPage />);
  await screen.findByTestId("status-block");

  const money = paragraphs("money-block");
  expect(money.some((line) => line.startsWith("Refund owed "))).toBe(false);

  // "Not yet back" is gone with the rest of the outstanding-label family: the five lines print
  // what came back and what a person owes, and an order-total difference under a third label was
  // one number wearing three words. The pending sentence above the block is the whole statement
  // about this row's refund, and the cost line is the only figure the block prints.
  expect(money.some((line) => line.startsWith("Not yet back "))).toBe(false);
  expect(money).toContain("Total Paid: 80.00 EGP (Credit Card)");

  const page = (document.body.textContent ?? "").replace(/\s+/g, " ");
  // The caution is the state's own sentence and it prints: a settled figure does not make it false.
  expect(page).toContain(REFUND_PENDING_SENTENCE);
  // And the old prose that repeated the block's figure is gone.
  expect(page).not.toMatch(/We are finishing your refund/);
});
