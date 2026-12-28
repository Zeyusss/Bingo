/** @jest-environment jsdom */
// Every action on the case panel raises its refusal into its own block, and exactly once.
//
// The panel used to draw one sentence at the foot, which was right in the reopen state and wrong in
// the close state - the answer to a click landed about 500px below the control that raised it. It
// now has a placement per action, held in a `Record<FailureSource, React.ReactNode>`, so a seventh
// action cannot be added to the union without a placement: the object literal stops compiling.
//
// That guard is the type. What a type cannot say is that the record is *wired* - that the block for
// an action renders its entry and no other - so this case drives one action's failure end to end and
// asserts the panel draws one alert, with that action's sentence.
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
  default: { get: (...a: any[]) => getMock(...a), post: (...a: any[]) => postMock(...a), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

// The same shapes the panel's own suite uses: the case read answers the case plus the two figures
// the panel prices from (row 1300), and a case whose refund is owed by hand carries the cap and the
// decision it was priced from.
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

describe("the case panel's refusals", () => {
  it("draws the settle refusal once, in the block that raised it", async () => {
    const chargeback =
      "This payment was taken back through a chargeback, so the buyer already has the money. Recording a hand payout would pay them twice, so nothing was written.";
    getMock.mockResolvedValue(panelBody(handCase()));
    postMock.mockRejectedValue({ response: { status: 409, data: { message: chargeback, details: { reason: "chargeback_dispute" } } } });

    render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Refund by hand" })).toBeTruthy());
    fireEvent.click(screen.getByText("I paid this by hand"));
    fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), { target: { value: "TRX-9" } });
    fireEvent.click(screen.getByText("Yes, record the payout"));

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    // One alert, not one per placement: a record whose entries all pointed at the same block, or a
    // block that rendered every entry, would draw the same sentence several times on one screen.
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toBe(chargeback);
  });
});
