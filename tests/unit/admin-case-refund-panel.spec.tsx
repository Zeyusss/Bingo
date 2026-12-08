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
  await waitFor(() => expect(screen.getByText(/The buyer has been told the money was paid/)).toBeTruthy());
  // Said once. The intro paragraph used to repeat this sentence over the same
  // confirmation, so the panel said the same thing twice.
  expect(screen.getAllByText(/buyer has been told/i).length).toBe(1);
  // And the amount cell stops being an instruction to pay: the case is paid.
  expect(screen.queryByText("Amount to pay the buyer")).toBeNull();
  expect(screen.getByText("Refund amount")).toBeTruthy();
});

it("reads a 409 as someone else settling it, not as a failure", async () => {
  getMock.mockResolvedValue({ data: { case: handCase() } });
  postMock.mockRejectedValue({
    response: { status: 409, data: { message: "This case is not waiting for a hand refund." } },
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
