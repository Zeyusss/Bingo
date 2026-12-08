/**
 * @jest-environment jsdom
 */
// A hand refund could only ever be finished by calling the API by hand. The
// refunds queue refuses a case-owned row on purpose (settling it there would flip
// the order and leave the case waiting with no ledger row), and the admin order
// page had no case panel, so the settle route had no caller at all (row 917).
//
// What is tested here is the caller, not the money path: the amount is on screen
// before the click, the click posts to the route that already exists, a second
// admin's click reads as someone else getting there first rather than as a
// failure, and an order that needs no hand refund gets no panel.
import React from "react";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
    put: jest.fn(),
  },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";
import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 1250,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const handCase = (extra: any = {}) => ({
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 125000,
  refundOwedMinor: 125000,
  ...extra,
});

// The page reads the order; the panel reads the case for that order.
const wire = (orderBody: any, caseBody: any) => {
  getMock.mockImplementation((url: string) => {
    if (url.includes("/order/api/cases/")) return Promise.resolve({ data: { case: caseBody } });
    return Promise.resolve({ data: { order: orderBody } });
  });
};

it("mounts the panel on an order whose refund has to be paid by hand", async () => {
  // The order total differs from the refund so the assertion cannot pass on the
  // page's own total line instead of the panel's amount.
  wire(order({ refundStatus: "manual_pending", total: 2000 }), handCase());
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Refund by hand")).toBeTruthy());
  // The amount a person has to hand over is the decision's, in EGP, before any click.
  expect(screen.getByText("1,250.00 EGP")).toBeTruthy();
  expect(screen.getByText("Amount to pay the buyer")).toBeTruthy();
  expect(screen.getByText(/waiting to be paid by hand/)).toBeTruthy();
});

it("shows no panel on an order that needs no hand refund", async () => {
  wire(order({ refundStatus: "refunded" }), handCase({ refundStatus: "refunded" }));
  render(React.createElement(OrderPage));
  await waitFor(() => expect(screen.getByText("Payment Status:")).toBeTruthy());
  expect(screen.queryByText("Refund by hand")).toBeNull();
});

it("records the payout against the case route, with the reference the admin typed", async () => {
  getMock.mockResolvedValue({ data: { case: handCase() } });
  postMock.mockResolvedValue({ data: { settled: true } });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund by hand")).toBeTruthy());

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "TRX-9" },
  });
  fireEvent.click(screen.getByText("I paid this by hand"));
  // The confirm restates the amount, because the click is the moment money is
  // recorded and the button alone does not say how much.
  expect(screen.getByText(/This records that you paid 1,250.00 EGP/)).toBeTruthy();
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() =>
    expect(postMock).toHaveBeenCalledWith("/order/api/cases/case-1/settle-refund", { reference: "TRX-9" })
  );
  // The sentence has to be true. Nothing notifies the buyer from this route, and
  // this panel used to say they had been told.
  await waitFor(() =>
    expect(screen.getByText(/The ledger row and the case are written\. This screen does not notify the buyer\./)).toBeTruthy()
  );
  expect(screen.queryByText(/buyer has been told/i)).toBeNull();
  // And the amount cell stops being an instruction to pay: the case is paid.
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
  expect(screen.getByText("Refund amount")).toBeTruthy();
});

it("reads the already-settled 409 as someone else settling it, not as a failure", async () => {
  getMock.mockResolvedValue({ data: { case: handCase() } });
  postMock.mockRejectedValue({
    response: {
      status: 409,
      data: { message: "This cash refund has already been settled, so nothing more was written.", details: { reason: "already_settled" } },
    },
  });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund by hand")).toBeTruthy());
  fireEvent.click(screen.getByText("I paid this by hand"));
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() =>
    expect(screen.getByText(/Someone else settled this case while this page was open/)).toBeTruthy()
  );
  // No red, no "failed": the payout is recorded and this admin simply lost the race.
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("I paid this by hand")).toBeNull();
  expect(screen.queryByText("Yes, record the payout")).toBeNull();
  // The case state has to agree with that sentence. It read "waiting to be paid
  // by hand" here, because the state field only knew about this admin's own
  // click, so the panel said the case was paid and still waiting at once.
  expect(screen.getByText("paid")).toBeTruthy();
  expect(screen.queryByText(/waiting to be paid by hand/)).toBeNull();
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
});

it("shows the route's own refusal instead of calling it a race", async () => {
  // Every 409 used to read as "someone else settled this case", which is a false
  // statement for a refusal that has nothing to do with a race - and it hid the
  // sentence that says why no money was written. A chargeback that already took the
  // payment back is the one an admin must not miss.
  getMock.mockResolvedValue({ data: { case: handCase() } });
  const chargeback =
    "This payment was taken back through a chargeback, so the buyer already has the money. Recording a hand payout would pay them twice, so nothing was written. The chargeback recorded on this order is what closes it.";
  postMock.mockRejectedValue({
    response: { status: 409, data: { message: chargeback, details: { reason: "chargeback_dispute" } } },
  });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund by hand")).toBeTruthy());
  fireEvent.click(screen.getByText("I paid this by hand"));
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  expect(screen.getByRole("alert").textContent).toBe(chargeback);
  expect(screen.queryByText(/Someone else settled this case/)).toBeNull();
});

it("stops inviting the transfer when a chargeback stands in the way", async () => {
  // The refusal at the record step is one step too late: this panel tells a person
  // to pay the buyer, and money that has left is not refused by a route. So the
  // panel must not instruct, must not present the amount as payable, and must not
  // offer the button.
  const blocked =
    "This payment was taken back through a chargeback, so the buyer already has the money. Recording a hand payout would pay them twice, so nothing was written. The chargeback recorded on this order is what closes it.";
  getMock.mockResolvedValue({ data: { case: handCase(), handPayoutBlocked: blocked } });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  // The heading stops inviting too: "Refund by hand" over a body that says nothing
  // should be sent by hand is the same invitation in a larger font.
  await waitFor(() => expect(screen.getByText("Refund, not payable by hand")).toBeTruthy());
  expect(screen.queryByText("Refund by hand")).toBeNull();

  expect(screen.getByText(blocked)).toBeTruthy();
  expect(screen.queryByText(/pay the buyer, then record it here/)).toBeNull();
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
  expect(screen.queryByText("I paid this by hand")).toBeNull();
  expect(screen.queryByText("Yes, record the payout")).toBeNull();
});

it("says nothing was paid when the route closed the case without a payout", async () => {
  // The closure returns ok rather than 409: the case IS settled, just not by this
  // person's money. One success sentence for both told an admin a payout had been
  // recorded that never happened.
  getMock.mockResolvedValue({ data: { case: handCase() } });
  postMock.mockResolvedValue({ data: { settled: true, closedWithoutPayout: "hand_payout_recorded" } });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("Refund by hand")).toBeTruthy());
  fireEvent.click(screen.getByText("I paid this by hand"));
  fireEvent.click(screen.getByText("Yes, record the payout"));

  await waitFor(() =>
    expect(screen.getByText(/A hand payout was already recorded on this order, so the case was closed as settled and nothing was paid a second time/)).toBeTruthy()
  );
  expect(screen.queryByText(/ledger row and the case are written/)).toBeNull();
});
