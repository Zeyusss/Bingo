/**
 * @jest-environment jsdom
 */
// Row B. The money block has two branches: one for an order the service serves with a log, and one
// for an order it does not. The method line - "Payment method" and the words for how the buyer paid
// - existed only in the second, so on every order with a log the buyer was never told how they paid.
//
// It was filed as a suppression defect, because a refunded order is where it shows: once the whole
// refund has come back the money sentence has nothing left to say, the block prints one line fewer,
// and the missing method is the only thing on the line. The suppression was never the cause, so
// these cases assert the method on the branch that had no line for it, in both of the states that
// hide it best - a settled refund, and the ordinary paid order that was never refunded at all.
//
// The last case is the branch that always had the line. It is here so the shared helper cannot be
// fixed for one branch by breaking the other, which is what a second copy of the ternary would have
// allowed.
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
import { PAYMENT_METHOD_LABEL } from "../../packages/utils/payment-copy";

const baseState = {
  status: "Placed",
  deliveryStatus: "Placed",
  moneyState: "paid",
  headline: "placed",
  paymentTerms: "prepaid",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  refundedMinor: 0,
  unknownKinds: [],
};

const row = (over: Record<string, any> = {}, state: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Placed",
  deliveryStatus: "Placed",
  paymentMethod: "Credit Card",
  total: 80,
  refundStatus: null,
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundMethod: null,
  items: [],
  createdAt: "2026-12-01T10:00:00Z",
  state: { ...baseState, ...state },
  ...over,
});

const route = (payload: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) throw Object.assign(new Error("no case"), { response: { status: 404 } });
    if (String(url).includes("/help-request/")) return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    return { data: { order: payload } };
  });

/** The money block's own lines, one per paragraph, whitespace collapsed. */
const money = (): string[] =>
  Array.from(screen.getByTestId("money-block").querySelectorAll("p")).map((p) =>
    (p.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

afterEach(cleanup);

it("says how the buyer paid on an order served with a log", async () => {
  route(row());
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The branch prints its own money sentence as well; the method is an added line, not a replacement.
  expect(money()).toContain(`${PAYMENT_METHOD_LABEL} Credit Card`);
});

it("still says it on a settled refund, where the money sentence has nothing left to say", async () => {
  route(row({ status: "Cancelled", refundStatus: "refunded", refundedMinor: 8000, refundSettledMinor: 8000 }, {
    status: "Cancelled",
    moneyState: "refunded",
    headline: "cancelled",
    refundedMinor: 8000,
  }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  // The state this row was filed from: the block goes quiet, and the method is the line that was
  // missing. Asserting the sentence is absent keeps the case honest about which state it is in -
  // if the money line ever comes back here, this case stops being the one the row described.
  expect(money()).not.toContain("Payment The shop has your payment and is getting the order ready.");
  expect(money()).toContain(`${PAYMENT_METHOD_LABEL} Credit Card`);
});

it("keeps the cash word on the same branch", async () => {
  // The value the order service stores for a cash placement (checkout.ts writes "Cash on Delivery"),
  // not the checkout page's id: the helper answers for the stored word, and a fixture carrying the
  // id would have tested the fixture rather than the rule.
  route(row({ paymentMethod: "Cash on Delivery" }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(money()).toContain(`${PAYMENT_METHOD_LABEL} Cash on Delivery`);
});

it("still says how the buyer paid on an order served without a log", async () => {
  route(row({ state: undefined }));
  render(<OrderPage />);
  await screen.findByTestId("money-block");

  expect(money()).toContain(`${PAYMENT_METHOD_LABEL} Credit Card`);
});
