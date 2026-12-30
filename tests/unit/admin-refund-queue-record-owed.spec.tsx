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
import { refundOwedMinorFromEgp } from "../../apps/admin-ui/src/utils/record-owed";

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

const renderPage = async (row: Record<string, unknown> = caplessRow) => {
  get.mockResolvedValue({
    data: { success: true, orders: [row], total: 1, totalPages: 1, currentPage: 1 },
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

it("defines the conversion once, in its own module", () => {
  // The move left a second, identical copy in utils/refund-queue.ts with no importer - dead code on
  // the file whose whole purpose is that there is one conversion, and the copy a page author would
  // find first because that module already exports the queue-row helpers. This pins it out.
  const queueModule = require("../../apps/admin-ui/src/utils/refund-queue");
  expect(queueModule.refundOwedMinorFromEgp).toBeUndefined();
  expect(typeof refundOwedMinorFromEgp).toBe("function");
});

it("names the order the figure will be measured against when the case is not the row's own", async () => {
  // The clear route prices the figure against the total of the order its case belongs to, so on a
  // row whose case sits on a sibling order of the same payment the person is typing against a
  // figure this row never shows them. Naming that order is what turns the route's "more than this
  // order can still owe" refusal into something a person can check.
  await renderPage({ ...caplessRow, openCaseOrderNumber: "ORD-1013" });

  const named = document.querySelector("[data-record-owed-order]") as HTMLElement;
  expect(named).toBeTruthy();
  expect(named.textContent).toContain("ORD-1013");
  // It sits inside the control, beside the field it qualifies, rather than anywhere on the row.
  expect(named.closest("[data-record-owed]")).toBeTruthy();
});

it("names no second order when the case is the row's own", async () => {
  // The same control on the ordinary row: one order, already named by the row itself, and a line
  // repeating it would be the row saying one fact twice.
  await renderPage();

  expect(document.querySelector("[data-record-owed-order]")).toBeNull();
});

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

it("sends the EGP figure the person typed, converted once to piastres", async () => {
  await renderPage();

  const { amount, submit } = control();
  // The row says "still owed 250.00 EGP" and the box is labelled EGP, so this is what an admin
  // types for that debt. The wire takes piastres: 250.00 EGP is 25000, and a page that asked for
  // piastres here recorded 2.50 against 250.00 - under the route's bound, so nothing refused it.
  fireEvent.change(amount, { target: { value: "250" } });
  fireEvent.click(submit);

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  // The case id, not the order id: the route is the case clear.
  expect(post.mock.calls[0][0]).toBe("/order/api/cases/case-1/clear-unattributed");
  expect(post.mock.calls[0][1]).toEqual({ amountMinor: 0, refundOwedMinor: 25000 });
});

it("refuses a figure it cannot read as EGP, and sends nothing", async () => {
  await renderPage();

  const { amount, submit } = control();
  for (const typed of ["abc", "12.345", "250.999", "-5", "1e3"]) {
    fireEvent.change(amount, { target: { value: typed } });
    fireEvent.click(submit);
    const refusal = await screen.findByText(/in EGP/);
    expect(refusal.closest("[data-record-owed-error]")).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  }
  // The separators the row itself prints are read, because a figure can be copied off it.
  fireEvent.change(amount, { target: { value: "1,250.50" } });
  fireEvent.click(submit);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0][1]).toEqual({ amountMinor: 0, refundOwedMinor: 125050 });
});

  it("converts a figure typed in EGP to the piastres the wire takes", () => {
    // The multiplication is the thing worth pinning: 250 typed against a 250.00 EGP debt is 25000
    // piastres, and the cut that shipped before this one sent 250, which is 2.50.
    expect(refundOwedMinorFromEgp("250")).toBe(25_000);
    expect(refundOwedMinorFromEgp("250.50")).toBe(25_050);
    expect(refundOwedMinorFromEgp(" 250 ")).toBe(25_000);
    // Thousands separators, because the row prints the figure that way and it can be copied.
    expect(refundOwedMinorFromEgp("1,250.00")).toBe(125_000);
    // Not figures: refused rather than rounded, because rounding records money nobody typed.
    expect(refundOwedMinorFromEgp("250.999")).toBeNull();
    expect(refundOwedMinorFromEgp("12.345")).toBeNull();
    expect(refundOwedMinorFromEgp("abc")).toBeNull();
    expect(refundOwedMinorFromEgp("-5")).toBeNull();
    expect(refundOwedMinorFromEgp("1e3")).toBeNull();
    expect(refundOwedMinorFromEgp("")).toBeNull();
    expect(refundOwedMinorFromEgp(undefined as any)).toBeNull();
  });
