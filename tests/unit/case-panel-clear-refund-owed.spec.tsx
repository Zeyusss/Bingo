/**
 * @jest-environment jsdom
 */
// The panel's half of the clear: a figure the order records as still owed can be withdrawn,
// and the control that does it is only on the screen when there is a figure to withdraw.
//
// What these cases hold, in the order they matter: no figure, no control - the route refuses a
// row that records none, and a button whose only outcome is a refusal is worse than no button.
// A figure, a confirm step that posts nothing until it is confirmed - this removes a money
// figure from the record. And a refusal from the route shown as the route wrote it, because its
// sentence names the recorded figure and the figure the order would claim without it, which is
// the only thing on the screen that tells an operator what to do next.
//
// The case that would go red on the regression this cut exists to prevent: with the confirm step
// removed, the click posts on the first press, and the second case fails on `postMock` having
// been called before the confirmation.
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

const caseRow = (extra: any = {}) => ({
  id: "case-1",
  refundStatus: null,
  decidedAt: "2026-12-09T06:00:00.000Z",
  ...extra,
});

const panelBody = (owedMinor: number | null, extra: any = {}) => ({
  data: {
    case: caseRow(),
    refundSettledMinor: 0,
    refundSettledBaseMinor: null,
    orderRefundStatus: null,
    orderRefundOwedMinor: owedMinor,
    ...extra,
  },
});

const mount = async () => {
  render(React.createElement(CaseRefundPanel, { orderId: "case-1", orderRef: "Order #000001" }));
  await waitFor(() => expect(getMock).toHaveBeenCalled());
};

const heading = () => screen.queryByText("The amount this order still owes");

it("draws no control when the order records no figure", async () => {
  getMock.mockResolvedValue(panelBody(null));
  await mount();

  await waitFor(() => expect(heading()).toBeNull());
});

it("posts nothing until the clear is confirmed, then names the case", async () => {
  getMock.mockResolvedValue(panelBody(30_00));
  postMock.mockResolvedValue({ data: { cleared: true, clearedMinor: 30_00 } });
  await mount();

  await waitFor(() => expect(heading()).toBeTruthy());
  fireEvent.click(screen.getByText("Clear the recorded amount"));
  expect(postMock).not.toHaveBeenCalled();

  // The confirm step says what the click does, and it is the only thing between the button and
  // the write.
  expect(screen.getByText(/It does not set it to zero/)).toBeTruthy();
  fireEvent.click(screen.getByText("Yes, clear the figure"));

  await waitFor(() => expect(postMock).toHaveBeenCalled());
  expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/clear-refund-owed");
});

it("removes the control and says what happened once the figure is cleared", async () => {
  getMock.mockResolvedValue(panelBody(30_00));
  postMock.mockResolvedValue({ data: { cleared: true, clearedMinor: 30_00 } });
  await mount();

  await waitFor(() => expect(heading()).toBeTruthy());
  fireEvent.click(screen.getByText("Clear the recorded amount"));
  fireEvent.click(screen.getByText("Yes, clear the figure"));

  await waitFor(() => expect(heading()).toBeNull());
  expect(screen.getByRole("status").textContent).toContain("was cleared");
});

it("shows the route's refusal as it was written, and leaves the control in place", async () => {
  getMock.mockResolvedValue(panelBody(30_00));
  const refusal =
    "This order's refund is still live, so the 30.00 EGP recorded here is what the queue prices from.";
  postMock.mockRejectedValue({ response: { data: { message: refusal } } });
  await mount();

  await waitFor(() => expect(heading()).toBeTruthy());
  fireEvent.click(screen.getByText("Clear the recorded amount"));
  fireEvent.click(screen.getByText("Yes, clear the figure"));

  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(refusal));
  // A refusal is not a clear: the figure is still there, so the control still is too.
  expect(heading()).toBeTruthy();
});
