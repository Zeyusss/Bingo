/**
 * @jest-environment jsdom
 */
// The refund of the buyer's money, which the panel could not record at all.
//
// POST /order/api/cases/:id/decision has always taken an outcome, an amount and the
// lines it gives back, and nothing in the dashboard rendered it: the panel's only
// decisions were the two closes that pay nobody. So a case whose buyer was owed money
// could be read and could not be paid.
//
// Three things are held to here because they are money: the sentence before the click
// says what will happen and nothing says it happened until the route has answered; a
// refusal is printed in the route's own words, which is where the ceiling is stated;
// and a case the route will not decide does not draw the form at all.
import React from "react";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
  },
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { formatEgp } from "../../apps/admin-ui/src/utils/format-currency";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  status: "open",
  refundStatus: null,
  decidedAt: null,
  decisionAmountMinor: null,
  type: "damaged",
  openedAt: new Date(Date.now() - 72 * 3_600_000).toISOString(),
  adminRequestDueAt: null,
  sellerAnsweredAt: null,
  ...over,
});

const payload = (over: Record<string, any> = {}) => ({
  data: {
    case: caseRow(over),
    events: [],
    photos: [],
    handPayoutBlocked: null,
    refundSettledMinor: null,
    refundSettledBaseMinor: null,
    refundSettledAt: null,
    orderRefundStatus: null,
    orderStamp: { status: "Paid" },
    reopen: null,
    role: "admin",
  },
});

const mount = async (data: any, props: Record<string, any> = {}) => {
  getMock.mockResolvedValue(data);
  render(
    React.createElement(CaseRefundPanel, {
      orderId: "order-1",
      orderRef: "Order #aaaaaa",
      orderStatus: "Paid",
      orderTotalMinor: 50000,
      orderRefundedMinor: 0,
      ...props,
    })
  );
  await screen.findByText("Order #aaaaaa");
};

describe("the refund form", () => {
  it("names the figure the route will send, before anything is clicked", async () => {
    await mount(payload());
    expect(screen.getByText("Refund the buyer")).toBeTruthy();
    expect(screen.getByText(new RegExp(`This refunds the rest of the order, ${formatEgp(500)}`))).toBeTruthy();
    expect(screen.getByText(`Refund ${formatEgp(500)} to the buyer`)).toBeTruthy();
  });

  it("prices what is left of the order, not the order's total", async () => {
    await mount(payload(), { orderRefundedMinor: 20000 });
    expect(screen.getByText(`Refund ${formatEgp(300)} to the buyer`)).toBeTruthy();
  });

  it("says nothing happened until the route answers", async () => {
    await mount(payload());
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    // The confirmation names the money, the order, the shop's balance and the case,
    // and it is all in the future: the money has not moved yet.
    expect(
      screen.getByText(
        new RegExp(
          `This sends ${formatEgp(500)} back to the buyer on Order #aaaaaa for everything on the order, takes the same amount off the shop's balance, and decides the case`
        )
      )
    ).toBeTruthy();
    expect(screen.queryByText(/The refund was recorded/)).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("sends the decision with the case's own reason and reports the record, not the promise", async () => {
    await mount(payload());
    postMock.mockResolvedValue({ data: { ok: true } });
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(500)}`));

    await waitFor(() => expect(screen.getByText(/The refund was recorded on this case/)).toBeTruthy());
    expect(postMock.mock.calls[0][0]).toBe("/order/api/cases/case-1/decision");
    expect(postMock.mock.calls[0][1]).toEqual({ outcome: "full_refund", reasonCode: "damaged" });
  });

  it("prints the route's refusal as the route worded it", async () => {
    await mount(payload());
    const refusal =
      "This order has 120.00 EGP left to refund, so a partial refund cannot be more than that.";
    postMock.mockRejectedValue({ response: { data: { message: refusal } } });
    fireEvent.click(screen.getByText(`Refund ${formatEgp(500)} to the buyer`));
    fireEvent.click(screen.getByText(`Yes, refund ${formatEgp(500)}`));

    expect(await screen.findByText(refusal)).toBeTruthy();
    expect(screen.queryByText(/The refund was recorded/)).toBeNull();
  });

  it("says so when the order has nothing left to refund", async () => {
    await mount(payload(), { orderRefundedMinor: 50000 });
    expect(screen.getByText(/This order has nothing left to refund/)).toBeTruthy();
    expect(screen.queryByText(/Refund .* to the buyer/)).toBeNull();
  });
});

describe("a case the route will not decide", () => {
  it("draws no refund form on a decided case", async () => {
    await mount(payload({ status: "decided", decidedAt: new Date().toISOString(), decisionOutcome: "no_refund" }));
    expect(screen.queryByText("Refund the buyer")).toBeNull();
    expect(screen.queryByText(/to the buyer$/)).toBeNull();
  });

  it("draws no refund form on a closed case", async () => {
    await mount(payload({ status: "closed" }));
    expect(screen.queryByText("Refund the buyer")).toBeNull();
  });

  it("draws no refund form when the order's own figures are not on the page", async () => {
    await mount(payload(), { orderTotalMinor: undefined, orderRefundedMinor: undefined });
    expect(screen.queryByText("Refund the buyer")).toBeNull();
  });
});
