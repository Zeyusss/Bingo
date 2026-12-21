/**
 * @jest-environment jsdom
 */
// The buyer's order card on an order their bank took the money back on.
//
// The card said three things at once and two of them were false. The stage line read the
// event log and printed "The shop has your payment and is getting the order ready"; the
// refund sentence read the loss columns and printed "There is no refund from us to wait for,
// because your bank has taken this payment back through a chargeback"; the figure under it
// read the refund status and said "Not confirmed back". One screen, one question - where is
// my money - and three readers answering it from three columns, none of them the owner.
//
// The cut is that the card decides this once (`moneyOutcomeOf`) and every reader takes that
// answer. So this spec drives the real page on a loss row and holds the three lines to the
// same fact, then holds each reader to it separately, because a future edit that moves one
// of them back to its own column has to red here rather than pass on the other two.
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

import { PAYMENT_FIGURE_LABEL, PAYMENT_LINE } from "../../packages/utils/payment-copy";

// Literals, not `refundLineFor(...)`. Five existing specs compare against the function
// rather than a string, so a tense change there follows the function and keeps passing. These
// two rows have to say what they say.
const LOST_REFUND_SENTENCE =
  "There is no refund from us to wait for, because your bank has taken this payment back through a chargeback.";
const OPEN_REFUND_SENTENCE =
  "There is no refund from us to wait for while your bank is taking this payment back through a chargeback.";
const SHOP_HAS_IT = "The shop has your payment and is getting the order ready.";
const DISPUTE_OPEN =
  "Your bank is taking this payment back through a chargeback, so nothing is settled on this order until the bank decides.";
const STAGE_LOSS =
  "Your bank has taken this payment back through a chargeback, so the shop does not have your money.";

const state = (over: Record<string, any> = {}) => ({
  status: "Paid",
  deliveryStatus: "Processing",
  moneyState: "paid",
  headline: "placed",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  refundedMinor: 0,
  unknownKinds: [],
  ...over,
});

// A paid order the bank clawed back. `reconciliation.ts` writes the loss columns and never
// touches the status, so the row keeps the refund status it had - which is exactly why the
// status cannot be the answer to this question.
const lossRow = (over: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: "unverified",
  refundSweepStopped: "chargebackLoss",
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  state: state(),
  ...over,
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

it("tells one story about a chargeback-lost order: the bank has the money", async () => {
  route(lossRow());

  render(<OrderPage />);

  // The stage line and the refund sentence, on the same row. There is no third statement to
  // hold to them any more: the figure that named the bank is gone from this card, because the
  // buyer's payload does not carry the bank's amount and `total - settled` is the order's
  // remainder, not the loss. The partly-settled case that pins the difference lives at
  // `buyer-money-block.spec.ts:189`, "does not claim money is owed when the commitment is
  // already settled, and still shows what moved".
  await waitFor(() => expect(screen.getByText(STAGE_LOSS)).toBeTruthy());
  expect(screen.getByText(LOST_REFUND_SENTENCE)).toBeTruthy();
  expect(screen.queryByText(PAYMENT_FIGURE_LABEL.takenBackByBank)).toBeNull();
});

it("does not leave the stage line claiming the shop has the money", async () => {
  // The stage line reads the event log, and the log says the order is placed and paid: true
  // of the order, false about the money. It was the line that made the card contradict itself.
  route(lossRow());

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(STAGE_LOSS)).toBeTruthy());
  expect(screen.queryByText(SHOP_HAS_IT)).toBeNull();
});

it("does not leave the payment block saying the shop has the payment", async () => {
  // The fourth reader of the same question, and the one the first version of this spec
  // found: the payment block printed its own paid sentence from the money state, so the
  // card still said "the shop has your payment" under a stage line saying the bank had
  // taken it back. It takes the card's answer now and says nothing on a loss row, which is
  // what that block does in every state another line already answers.
  route(lossRow());

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(STAGE_LOSS)).toBeTruthy());
  expect(screen.queryByText(PAYMENT_LINE.paidInProgress)).toBeNull();
  // And it names no amount as the bank's: the card cannot know one, so it does not print one.
  expect(screen.queryByText(PAYMENT_FIGURE_LABEL.takenBackByBank)).toBeNull();
});

it("does not leave the figure reading as an unconfirmed refund", async () => {
  // The figure read the refund status, which on a loss row still says unverified, so it
  // printed the total less what had settled - a figure that means "we do not know yet" on a
  // row where the answer is that the money already left through the bank.
  route(lossRow());

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(STAGE_LOSS)).toBeTruthy());
  expect(screen.queryByText(/Not confirmed back/)).toBeNull();
  // The opposite false claim is gone too: no figure under a label naming the bank.
  expect(screen.queryByText(PAYMENT_FIGURE_LABEL.takenBackByBank)).toBeNull();
});

it("says the bank is taking the payment, not that it has, while the dispute is open", async () => {
  // `chargeback-order-writes.ts` writes refundStatus "disputed" when the dispute OPENS
  // (`if (decision === "open")`) and writes it again when it is lost (`won ? null : "disputed"`),
  // so the column means "a dispute touched this order" and cannot say which. Reading the token
  // as the clawback told a buyer whose dispute was still in flight that their money had gone.
  route(lossRow({ refundStatus: "disputed", refundSweepStopped: null }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(DISPUTE_OPEN)).toBeTruthy());
  expect(screen.queryByText(STAGE_LOSS)).toBeNull();
  // The refund line agrees with the stage line: in progress, not completed.
  expect(screen.getByText(OPEN_REFUND_SENTENCE)).toBeTruthy();
  expect(screen.queryByText(LOST_REFUND_SENTENCE)).toBeNull();
  // The figures stay as they were: nothing has been taken back yet, so nothing is labelled as
  // taken back.
  expect(screen.queryByText(PAYMENT_FIGURE_LABEL.takenBackByBank)).toBeNull();
  // And the cancel button is not offered, because the route refuses a cancel on a row whose
  // refund status is set (409 "already being refunded or is under a payment dispute").
  expect(screen.queryByText(/Cancel Order/)).toBeNull();
});

it("says the bank took the payment once the dispute is lost, and drops the button", async () => {
  // The other side of the same column: the loss is identified by the loss itself, which the
  // server sends as the sweep's stop token.
  route(lossRow({ refundStatus: "disputed", refundSweepStopped: "chargebackLoss" }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(STAGE_LOSS)).toBeTruthy());
  expect(screen.queryByText(DISPUTE_OPEN)).toBeNull();
  // And the refund line on the loss row says the bank has taken it, not that it is taking it.
  expect(screen.getByText(LOST_REFUND_SENTENCE)).toBeTruthy();
  expect(screen.queryByText(OPEN_REFUND_SENTENCE)).toBeNull();
  // The label stays absent here as it is on every other loss row: the card names the bank in
  // the sentence, not over an amount it cannot check.
  expect(screen.queryByText(PAYMENT_FIGURE_LABEL.takenBackByBank)).toBeNull();
  expect(screen.queryByText(/Cancel Order/)).toBeNull();
});

it("does not offer to cancel an order whose money the bank took back", async () => {
  // The cancel route refuses a row whose refund status says disputed, but a lost chargeback
  // keeps whatever status it had, so on the commonest loss row the route's guard passes: the
  // claim sets the status to pending and a refund goes out on money the bank already took.
  // The button is the buyer's way in, so it is gone on this row.
  route(lossRow());

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(STAGE_LOSS)).toBeTruthy());
  expect(screen.queryByText(/Cancel Order/)).toBeNull();
});

it("still offers the cancel button when nothing was taken back", async () => {
  // The control, and the reason this is keyed on the loss and not on the status: an ordinary
  // paid, unpacked order is exactly what the button is for.
  route(lossRow({ refundStatus: null, refundSweepStopped: null }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(SHOP_HAS_IT)).toBeTruthy());
  expect(screen.getByText(/Cancel Order/)).toBeTruthy();
});

it("still says the shop has the payment when nothing was taken back", async () => {
  // The control: the same page, the same columns, no loss. The stage sentence must still be
  // the paid one, so the branch above is keyed on the loss and not on the money state.
  route(lossRow({ refundStatus: null, refundSweepStopped: null }));

  render(<OrderPage />);

  await waitFor(() => expect(screen.getByText(SHOP_HAS_IT)).toBeTruthy());
  expect(screen.queryByText(STAGE_LOSS)).toBeNull();
  expect(screen.queryByText(PAYMENT_FIGURE_LABEL.takenBackByBank)).toBeNull();
});
