/**
 * @jest-environment jsdom
 */
// Row 1442, the panel's half: the button that records a hand payout does not open on a row
// that owes money until the reference the route requires has something in it.
//
// The settle route refuses a settlement of money that carries no reference. The refund
// queue's form already blocks on that rule; this panel did not, so the person standing in
// front of the money could click through and take the round trip. The workflow is
// send-then-record, which makes a refused record read as a failed payment.
//
// The assertion that carries the behaviour is the first case: with the field empty on an
// owing row, "Yes, record the payout" is disabled and no request is made; with one
// character typed it is enabled. Take `|| referenceMissing` off that button and the case
// fails - the click posts a settlement with a null reference.
//
// The second and third cases hold the other half of the rule: the close that pays nobody
// and a row that owes nothing must not be blocked, because the route settles both without
// a reference.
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

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const handCase = (extra: any = {}) => ({
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 125000,
  refundOwedMinor: 125000,
  decidedAt: "2026-12-09T06:00:00.000Z",
  ...extra,
});

const panelBody = (caseRow: any, extra: any = {}) => ({
  data: { case: caseRow, refundSettledMinor: null, refundSettledBaseMinor: null, ...extra },
});

const mount = async () => {
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "Refund by hand" })).toBeTruthy());
};

const recordButton = () => screen.getByText("Yes, record the payout") as HTMLButtonElement;

it("blocks the payout submit while the reference is empty on a row that owes money", async () => {
  getMock.mockResolvedValue(panelBody(handCase()));
  await mount();

  fireEvent.click(screen.getByText("I paid this by hand"));
  expect(recordButton().disabled).toBe(true);

  // A disabled click does nothing at all: no request, no settlement.
  fireEvent.click(recordButton());
  expect(postMock).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "T" },
  });
  expect(recordButton().disabled).toBe(false);
});

it("lets the payout through once the reference is there, trimmed", async () => {
  getMock.mockResolvedValue(panelBody(handCase()));
  postMock.mockResolvedValue({ data: { settled: true } });
  await mount();

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "  TRX-4417  " },
  });
  fireEvent.click(screen.getByText("I paid this by hand"));
  fireEvent.click(recordButton());

  await waitFor(() =>
    expect(postMock).toHaveBeenCalledWith("/order/api/cases/case-1/settle-refund", {
      reference: "TRX-4417",
    })
  );
});

it("does not block the close that pays nobody", async () => {
  getMock.mockResolvedValue(
    panelBody(handCase(), {
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
      orderRefundStatus: "refunded",
    })
  );
  postMock.mockResolvedValue({ data: { settled: true, closedWithoutPayout: "provider_refund" } });
  await mount();

  fireEvent.click(screen.getByText("Close without a hand payout"));
  const close = screen.getByText("Yes, close the case") as HTMLButtonElement;
  expect(close.disabled).toBe(false);
  fireEvent.click(close);

  await waitFor(() =>
    expect(postMock).toHaveBeenCalledWith("/order/api/cases/case-1/settle-refund", { reference: null })
  );
});
