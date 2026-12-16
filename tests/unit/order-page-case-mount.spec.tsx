/**
 * @jest-environment jsdom
 */
// The order page draws the case on orders the old condition kept it off.
//
// The panel was mounted only when `order.refundStatus === "manual_pending"`. Two kinds
// of case send a person to the order page and neither has that status:
//
//   - a case the payment provider already refunded, where the order reads "refunded"
//     and only the case route can close it. That is the row the refunds queue links
//     here with "Open the case", so the button landed on a page with no case on it;
//   - a case still open or waiting on the seller, which is what the escalation notice
//     links to and what the new cases list opens.
//
// So the assertion is not "the panel is mounted": it is that the page reaches the case
// on an order whose refund state says something else, and that an order with no case is
// unchanged.
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), put: jest.fn(), post: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const order = (extra: any = {}) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 500,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const casePayload = {
  data: {
    case: {
      id: "case-1",
      status: "open",
      refundStatus: null,
      decidedAt: null,
      decisionAmountMinor: null,
      type: "not_received",
      openedAt: new Date(Date.now() - 86_400_000).toISOString(),
      adminRequestDueAt: null,
      sellerAnsweredAt: null,
    },
    events: [],
    photos: [],
    handPayoutBlocked: null,
    refundSettledMinor: null,
    refundSettledBaseMinor: null,
    refundSettledAt: null,
    orderRefundStatus: "refunded",
    orderStamp: { status: "Paid" },
    reopen: null,
    role: "admin",
  },
};

const mountWith = async (orderExtra: any, caseResponse: () => Promise<any>) => {
  getMock.mockImplementation((url: string) =>
    String(url).includes("/order/api/cases/")
      ? caseResponse()
      : Promise.resolve({ data: { order: order(orderExtra) } })
  );
  render(React.createElement(OrderPage));
  await screen.findByText("Payment Status:");
};

describe("the order page and the case on it", () => {
  it("draws the case on an order the provider already refunded", async () => {
    await mountWith({ refundStatus: "refunded" }, async () => casePayload);
    // The old condition would have rendered no panel at all here, which is what the
    // refunds queue's "Open the case" landed on.
    expect(await screen.findByText("Case on this order")).toBeTruthy();
  });

  it("draws the case on an order with no refund state at all", async () => {
    await mountWith({}, async () => casePayload);
    expect(await screen.findByText("Case on this order")).toBeTruthy();
  });

  it("hands the panel a total it cannot read, rather than a zero, when the order has none", async () => {
    // What the page does with a total it does not have is the difference between "nothing
    // was charged" and "this screen cannot say". It used to pass Math.round(Number(total
    // ?? 0) * 100), so an absent total arrived at the panel as 0 and the panel printed the
    // sentence for a genuine zero-total order - a fact about the buyer's money made up from
    // a field that was not there.
    await mountWith({ total: undefined }, async () => casePayload);
    const said = await screen.findAllByText(
      /This screen was not given the order's total, so it cannot say whether anything is left to refund/,
      { exact: false }
    );
    expect(said.length).toBeGreaterThan(0);
    expect(screen.queryByText(/This order's total is zero/, { exact: false })).toBeNull();
  });

  it("draws nothing extra on an order with no case", async () => {
    await mountWith({ refundStatus: "refunded" }, async () => {
      throw { response: { status: 404, data: { message: "No case is open for this order." } } };
    });
    await screen.findByText("Payment Status:");
    // The panel draws nothing when there is no case: the page is what it was, and no
    // sentence about a case is invented for an order that has none.
    expect(screen.queryByText("Case on this order")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Refund by hand" })).toBeNull();
  });
});
