/**
 * @jest-environment jsdom
 */
// Row 1326: the hand-refund panel offers no control in three states, so the case cannot be
// closed.
//
// The close that pays nobody was offered in one state only (`unprovable`). A case the
// provider had already covered, a case with no refund agreed, and a case this screen could
// not read all showed a sentence saying the case still needed closing and no control to do
// it. The decision is to widen, not to change the sentence: where the order reads as
// refunded the settle route closes the case as a provider refund without a figure
// (case-decision.ts, the refunded branch, `closedWithoutPayout = "provider_refund"`), so
// the panel offers that close in every one of those states. Where the order does not read
// as refunded the close is not offered and the sentence says what is missing instead of
// promising a button nobody can press.
//
// The assertion that carries the behaviour is the first three cases: "Close without a hand
// payout" is on the panel for a covered, a no_decision and an unreadable case on a refunded
// order. With the gate narrowed back to `unprovable` all three fail on a missing control.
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

// The three states that named no figure and offered no close on a refunded order.
const coveredBody = (extra: any = {}) =>
  panelBody(handCase(), { refundSettledMinor: 125000, refundSettledBaseMinor: 0, ...extra });
const noDecisionBody = (extra: any = {}) =>
  panelBody(handCase({ decisionAmountMinor: 0, refundOwedMinor: 0 }), {
    refundSettledMinor: 0,
    refundSettledBaseMinor: 0,
    ...extra,
  });
// An older server: the body carries no settled figure at all, which is the state the panel
// reads as "cannot be read" (null would price the decision in full).
const unreadableBody = (extra: any = {}) => ({ data: { case: handCase(), ...extra } });

const mount = async () => {
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "Refund by hand" })).toBeTruthy());
};

it("closes a covered case on a refunded order as a provider refund", async () => {
  getMock.mockResolvedValue(coveredBody({ orderRefundStatus: "refunded" }));
  postMock.mockResolvedValue({ data: { settled: true, closedWithoutPayout: "provider_refund" } });
  await mount();

  fireEvent.click(screen.getByText("Close without a hand payout"));
  fireEvent.click(screen.getByText("Yes, close the case"));
  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/settle-refund");
  await waitFor(() => expect(screen.getByText(/already paid this refund/)).toBeTruthy());
});

it("closes a no-decision case on a refunded order as a provider refund", async () => {
  getMock.mockResolvedValue(noDecisionBody({ orderRefundStatus: "refunded" }));
  postMock.mockResolvedValue({ data: { settled: true, closedWithoutPayout: "provider_refund" } });
  await mount();

  fireEvent.click(screen.getByText("Close without a hand payout"));
  fireEvent.click(screen.getByText("Yes, close the case"));
  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/settle-refund");
});

it("closes an unreadable case on a refunded order as a provider refund", async () => {
  getMock.mockResolvedValue(unreadableBody({ orderRefundStatus: "refunded" }));
  postMock.mockResolvedValue({ data: { settled: true, closedWithoutPayout: "provider_refund" } });
  await mount();

  fireEvent.click(screen.getByText("Close without a hand payout"));
  fireEvent.click(screen.getByText("Yes, close the case"));
  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/settle-refund");
});

it("still offers no close on a no-decision case whose order does not read as refunded, and says what is missing", async () => {
  getMock.mockResolvedValue(noDecisionBody({ orderRefundStatus: null }));
  await mount();

  expect(screen.queryByText("Close without a hand payout")).toBeNull();
  expect(screen.queryByText("I paid this by hand")).toBeNull();
  expect(
    screen.getByText(/the order does not read as refunded, so this case cannot be closed from here yet/i)
  ).toBeTruthy();
});

it("says the order reads as refunded where the close is offered", async () => {
  getMock.mockResolvedValue(coveredBody({ orderRefundStatus: "refunded" }));
  await mount();

  expect(
    screen.getByText(/the order reads as refunded, so this case can be closed from here/i)
  ).toBeTruthy();
});

it("does not claim the order holds no evidence on a state whose own sentence says it could not read it", async () => {
  getMock.mockResolvedValue(unreadableBody({ orderRefundStatus: null }));
  await mount();

  expect(screen.queryByText("Close without a hand payout")).toBeNull();
  expect(
    screen.getByText(
      /the order does not read as refunded, so this case cannot be closed from here yet, and this screen cannot tell whether the money came back/i
    )
  ).toBeTruthy();
  expect(screen.queryByText(/nothing on it says the money came back/)).toBeNull();
});
