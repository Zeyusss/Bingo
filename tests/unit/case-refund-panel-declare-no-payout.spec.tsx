/**
 * @jest-environment jsdom
 */
// The declare control: the only answer to the reopen guard that neither pays the buyer again nor
// throws the decision away.
//
// The guard refuses a reopen while a decided case carries the sweep's mark (case-sweep.job.ts,
// handPayoutOverdueWhere). Its sentence names two exits, and the panel draws the second one - this
// control - only on a stamped row, because a waiting row that is not stamped has nothing to
// declare and the route refuses it. Neither the control nor its absence was pinned: reverting the
// whole panel file to 796ec6748 left every panel spec green, which is what these cases close.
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

// The row the sweep stamps: decided, its refund waiting on a person, and the mark set because the
// decision is over a day old and nobody has recorded a payout for it.
const stampedCase = (extra: any = {}) => ({
  id: "case-1",
  status: "decided",
  refundStatus: "manual_pending",
  decisionAmountMinor: 125000,
  refundOwedMinor: 125000,
  decidedAt: "2026-12-09T06:00:00.000Z",
  handPayoutOverdueAt: "2026-12-18T06:00:00.000Z",
  ...extra,
});

const panelBody = (caseRow: any, extra: any = {}) => ({
  data: { case: caseRow, refundSettledMinor: null, refundSettledBaseMinor: null, ...extra },
});

const mount = async () => {
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "Refund by hand" })).toBeTruthy());
};

it("declares that no payout was recorded, on the stamped row the guard refuses on", async () => {
  getMock.mockResolvedValue(panelBody(stampedCase()));
  postMock.mockResolvedValue({ data: { declared: true, declaredAt: "2026-12-20T10:00:00.000Z" } });
  await mount();

  fireEvent.click(screen.getByText("No payout was recorded"));
  const note = await screen.findByLabelText(/What you checked, and why no payout was recorded/i);
  fireEvent.change(note, { target: { value: "Bank statement and provider list, both show nothing" } });
  fireEvent.click(screen.getByText("Declare that no payout was recorded"));

  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  // The route that writes the declaration, and the person's own sentence with it: the route refuses
  // a note under three characters, and a click without one is not a record of what was checked.
  expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/payout-not-recorded");
  expect(postMock.mock.calls[0][1]).toEqual({ note: "Bank statement and provider list, both show nothing" });
  // And the confirmation says what did and did not happen, because the case stays decided and the
  // question comes back if nothing is recorded.
  await waitFor(() =>
    expect(screen.getByText(/no payout was found for this decision/i)).toBeTruthy(),
  );
  expect(screen.getByText(/the question comes back/i)).toBeTruthy();
});

it("does not offer the declaration on a waiting row nobody has stamped", async () => {
  // A row that is waiting but not marked has nothing to declare: the route's own claim is the mark,
  // so a control here would offer a button whose only outcome is a refusal.
  getMock.mockResolvedValue(panelBody(stampedCase({ handPayoutOverdueAt: null })));
  await mount();

  expect(screen.queryByText("No payout was recorded")).toBeNull();
  expect(screen.queryByText("Declare that no payout was recorded")).toBeNull();
});

it("shows the route's own refusal beside the control rather than a generic line", async () => {
  getMock.mockResolvedValue(panelBody(stampedCase()));
  postMock.mockRejectedValue({
    response: { data: { message: "This case is not waiting on an unrecorded payout any more: it was settled, reopened or already declared. Reload the row before doing anything else." } },
  });
  await mount();

  fireEvent.click(screen.getByText("No payout was recorded"));
  const note = await screen.findByLabelText(/What you checked, and why no payout was recorded/i);
  fireEvent.change(note, { target: { value: "Checked the statement and the provider list" } });
  fireEvent.click(screen.getByText("Declare that no payout was recorded"));

  await waitFor(() => expect(screen.getByText(/not waiting on an unrecorded payout any more/i)).toBeTruthy());
});
