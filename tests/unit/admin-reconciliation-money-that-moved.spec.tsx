/**
 * @jest-environment jsdom
 */
// The reconciliation queue classified a row's money from `refundedMinor`, which is the cap a
// decision committed to and which also carries reservations - a cash decision writes its amount
// there before anything is paid. So an order whose case committed the whole total with nothing
// settled read as "full" and offered "Close as refunded" under a note saying the money had
// already gone back, and one that committed part of it read as "partial" and said the money came
// back in part. Both sentences were about money that never moved; the first also had a control
// that closes the order as Cancelled.
//
// The row is classified from the money that moved now, and a commitment with nothing settled has
// its own answer with no control at all. Rendered at the DOM, one row per shape.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";
import { recordRefusalForQueue } from "../../apps/order-service/src/utils/reconciliation-money";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 200,
  paymentMethod: "card",
  refundStatus: "manual",
    // Both columns the queue selects, null because no refund is recorded: a fixture
  // that omits them is a shape the server does not send, and the screen reads absence
  // as a figure it could not read.
  refundedMinor: null,
  refundSettledMinor: null,
needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: "stock released",
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const renderRows = async (orders: any[]) => {
  http.get.mockResolvedValue({
    // The server sends the refusal with each row (row 2233), computed by its own function.
    data: {
      success: true,
      orders: orders.map((order) => ({ ...order, recordRefusal: recordRefusalForQueue(order) })),
      total: orders.length,
      totalPages: 1,
    },
  });
  render(<ReconciliationQueuePage />);
  // The row itself, not the footer: the footer's count is drawn from the same response, but a
  // wait on the buyer's name is the one that says the decision cell has rendered.
  await waitFor(() => expect(screen.getByText("Nour Hassan")).toBeTruthy());
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("refuses the close on a commitment that covers the whole order and has settled nothing", async () => {
  // The money shape: the promise is the whole total, so the cap alone called this "full".
  // The commitment came from a case decision, so the row carries the case: the sentence names it,
  // and a fixture without one is a shape the server does not send for this money.
  await renderRows([
    row({ total: 200, refundedMinor: 20000, refundSettledMinor: 0, openCaseId: "case_01HZX9" }),
  ]);
  expect(screen.queryByText("Close as refunded")).toBeNull();
  expect(screen.queryByText("Complete order")).toBeNull();
  expect(screen.getByText("Refund committed, not paid out")).toBeTruthy();
  expect(
    screen.getByText(
      "A refund of 200.00 EGP is committed on this order and none of it has settled. Closing from this screen would record money as returned that has not moved, so the control is not offered here. The case on the order page is where a refund is decided and recorded.",
    ),
  ).toBeTruthy();
  // The sentence the cap used to earn, which is false here.
  expect(screen.queryByText(/already gone back in full/)).toBeNull();
});

it("names the condition the route reads on the disputed arm, not the dispute itself", async () => {
  // The route does not consult the dispute: it switches on the provider reading first, and a
  // provider that reports the money back in full closes the order whatever the row says. So a
  // sentence saying "refused until the dispute is settled" was false in that state, and one
  // saying "shows no refund" was false on a partial refund or a refund with no total to price.
  // What is true in every state is the one condition: the provider has not confirmed it all back.
  await renderRows([row({ status: "disputed", refundStatus: "disputed" })]);
  // The server's sentence now, with the condition appended for the queue's context: at the clear
  // the provider has already been asked, so the record's own words are complete; on the queue it
  // has not, and the route switches on the provider reading first (row 2233).
  const sentence = screen
    .getAllByTestId("action-detail")
    .map((node) => node.textContent ?? "")
    .join(" ");
  expect(sentence).toMatch(/under a bank dispute/i);
  expect(sentence).toMatch(/only when the payment provider confirms the whole order came back/i);
});

it("says the same on a part commitment, instead of saying the money came back in part", async () => {
  await renderRows([row({ total: 500, refundedMinor: 20000, refundSettledMinor: 0 })]);
  expect(screen.queryByText("Refunded in part")).toBeNull();
  expect(screen.queryByText("Close as refunded")).toBeNull();
  expect(screen.getByText("Refund committed, not paid out")).toBeTruthy();
  expect(screen.getByText(/A refund of 200\.00 EGP is committed on this order and none of it has settled/)).toBeTruthy();
});

it("still closes an order whose money really did go back in full", async () => {
  await renderRows([row({ total: 200, refundedMinor: 20000, refundSettledMinor: 20000 })]);
  expect(screen.getByText("Close as refunded")).toBeTruthy();
  expect(screen.getByText(/The money has already gone back in full/)).toBeTruthy();
  expect(screen.queryByText("Refund committed, not paid out")).toBeNull();
});

it("says the money came back in part when part of it settled", async () => {
  await renderRows([row({ total: 500, refundedMinor: 50000, refundSettledMinor: 20000 })]);
  expect(screen.getByText("Refunded in part")).toBeTruthy();
  expect(screen.queryByText("Close as refunded")).toBeNull();
  expect(screen.queryByText("Refund committed, not paid out")).toBeNull();
});

it("classifies from the settled figure even when the cap is lower", async () => {
  // The cap and the settled figure disagree in the other direction: money moved past what the
  // row records as committed. Money that moved decides, so this closes.
  await renderRows([row({ total: 200, refundedMinor: 5000, refundSettledMinor: 20000 })]);
  expect(screen.getByText("Close as refunded")).toBeTruthy();
  expect(screen.queryByText("Refund committed, not paid out")).toBeNull();
});
