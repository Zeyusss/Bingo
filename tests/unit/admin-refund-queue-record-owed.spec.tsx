/**
 * @jest-environment jsdom
 */
// The control that records what a capless row still owes, driven through the page.
//
// The helper test beside this one asserts what recordOwedNeedsAFigure answers, which is the helper
// and not the handler: replacing the call that consults it left every one of those cases green.
// The handler is the only thing between a blank box and a silent clear, because the route reads an
// absent figure as the plain clear every other caller sends - so a page that stopped refusing would
// clear the unattributed mark, record nothing, and tell the person it was done. So this renders the
// page, puts a blank in the control, fires it, and watches the request that must not go out.
//
// The filled arm is here for the same reason in the other direction: a case that only asserts
// "nothing was sent" passes on a control that does not exist at all.
import React from "react";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

const post = jest.fn();
const get = jest.fn();

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => get(...args),
    post: (...args: any[]) => post(...args),
  },
}));

import RefundsNeedingAttentionPage from "../../apps/admin-ui/src/app/dashboard/refunds/page";

afterEach(cleanup);

// Each case stands alone: the filled arm counts the calls, so a request left behind by the blank
// arm would make it fail for a reason that is not its own.
beforeEach(() => {
  jest.clearAllMocks();
});

const caplessRow = {
  id: "order-1",
  orderNumber: "ORD-1044",
  status: "Cancelled",
  paymentMethod: "Credit Card",
  total: 400,
  refundStatus: "manual",
  refundNote: "transfer_reversal_failed",
  refundOwedMinor: null,
  refundAttempts: 1,
  refundLastAttemptAt: "2026-12-08T00:00:00.000Z",
  refundedMinor: 0,
  // The two facts the control renders on: the route refuses a case it cannot find and an order
  // whose payment is not marked.
  refundUnattributedAt: "2026-12-08T00:00:00.000Z",
  openCaseId: "case-1",
  canSettle: false,
  user: { id: "u1", name: "Nour", email: "nour@example.com" },
  shop: { id: "s1", name: "Cairo Crafts" },
};

const renderPage = async () => {
  get.mockResolvedValue({
    data: { success: true, orders: [caplessRow], total: 1, totalPages: 1, currentPage: 1 },
  });
  post.mockResolvedValue({ data: { cleared: true, amountMinor: 0, refundedMinor: 0, refundOwedMinor: 25000 } });

  render(React.createElement(RefundsNeedingAttentionPage));

  // The row has to be on screen before anything can be typed into it.
  await screen.findByText("No amount recorded");
};

const control = () => {
  const amount = document.querySelector("[data-record-owed-amount]") as HTMLInputElement;
  const submit = document.querySelector("[data-record-owed-submit]") as HTMLButtonElement;
  return { amount, submit };
};

it("refuses a blank amount in the page, and sends nothing", async () => {
  await renderPage();

  const { amount, submit } = control();
  expect(amount).toBeTruthy();
  // Blank is the shape that would clear the mark and record nothing, because an absent figure is
  // what the route reads as the plain clear.
  fireEvent.change(amount, { target: { value: "" } });
  fireEvent.click(submit);

  // Beside the row that failed, not in the page's single error line.
  const refusal = await screen.findByText(/Nothing was cleared/);
  expect(refusal.closest("[data-record-owed-error]")).toBeTruthy();
  expect(post).not.toHaveBeenCalled();

  // Whitespace is the same refusal: the route trims before it decides whether a figure was sent.
  fireEvent.change(amount, { target: { value: "   " } });
  fireEvent.click(submit);
  await screen.findByText(/Nothing was cleared/);
  expect(post).not.toHaveBeenCalled();
});

it("sends a typed figure to the clear route, on the row's open case", async () => {
  await renderPage();

  const { amount, submit } = control();
  fireEvent.change(amount, { target: { value: "25000" } });
  fireEvent.click(submit);

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  // The case id, not the order id: the route is the case clear, and the typed string goes up
  // unparsed because the route is what judges a figure.
  expect(post.mock.calls[0][0]).toBe("/order/api/cases/case-1/clear-unattributed");
  expect(post.mock.calls[0][1]).toEqual({ amountMinor: 0, refundOwedMinor: "25000" });
});
