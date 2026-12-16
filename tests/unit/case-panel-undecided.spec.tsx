/**
 * @jest-environment jsdom
 */
// The case panel on an order that nobody has decided yet.
//
// The panel was built for the hand payout, and the order page mounted it only when the
// order read "manual_pending" - the state a case's own decision writes. So every
// sentence in it described a decided case, and an undecided one was kept out by the
// condition rather than by the component.
//
// The condition is gone: the panel now draws the case whatever the order's refund state
// says, because two kinds of case send a person to the order and neither is
// "manual_pending". That makes the undecided case the panel's own problem, and the
// sentence it used to fall through to ("this case's refund is already recorded as paid")
// a false statement about money on the screen where money is decided. These specs are
// about that sentence, and about the panel saying what the case actually is.
import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
  },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";
import { formatEgp } from "../../apps/admin-ui/src/utils/format-currency";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const payload = (over: Record<string, any> = {}, events: any[] = []) => ({
  data: {
    case: {
      id: "case-1",
      status: "open",
      refundStatus: null,
      decidedAt: null,
      decisionAmountMinor: null,
      type: "damaged",
      openedAt: hoursAgo(72),
      adminRequestAt: hoursAgo(53),
      adminRequestDueAt: hoursAgo(5),
      sellerAnsweredAt: null,
      sellerMessagedAt: null,
      ...over,
    },
    events,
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

const mount = async (data: any) => {
  getMock.mockResolvedValue(data);
  render(
    React.createElement(CaseRefundPanel, {
      orderId: "order-1",
      orderRef: "Order #aaaaaa",
      orderStatus: "Paid",
    })
  );
  await screen.findByText("Order #aaaaaa");
};

describe("the panel on an undecided case", () => {
  it("does not claim the refund was already paid", async () => {
    await mount(payload());
    expect(screen.queryByText(/already recorded as paid/)).toBeNull();
    expect(screen.getByText(/No decision has been made on this case yet/)).toBeTruthy();
    // No amount is agreed, and the cell says so rather than "None agreed", which
    // reads like a decision that was taken.
    expect(screen.getByText("Not decided")).toBeTruthy();
    expect(screen.queryByText("None agreed")).toBeNull();
    // And the case state is the case's own, not "no refund": an undecided case has
    // not had a refund decision, and printing the absence as one reads like a decision.
    expect(screen.getByText("Open, with the admin")).toBeTruthy();
    expect(screen.queryByText("no refund")).toBeNull();
  });

  it("names the case rather than calling it a hand refund", async () => {
    await mount(payload());
    expect(screen.getByText("Case on this order")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Refund by hand" })).toBeNull();
  });

  it("offers the two closes that move no money, which is what the route takes", async () => {
    await mount(payload());
    expect(screen.getByText("Close this case without paying the buyer")).toBeTruthy();
    expect(screen.getByText("Close with no refund")).toBeTruthy();
    expect(screen.getByText("Close as a replacement")).toBeTruthy();
  });

  it("says what the buyer says happened and whose clock is running", async () => {
    await mount(payload());
    expect(screen.getByText("Arrived damaged")).toBeTruthy();
    expect(screen.getByText("Ran out 5 hours ago")).toBeTruthy();
    expect(screen.getByText("No answer yet")).toBeTruthy();
  });

  it("draws the case's own log, so it can be read before it is decided", async () => {
    await mount(
      payload({}, [
        {
          id: "e1",
          at: hoursAgo(72),
          actorType: "buyer",
          kind: "opened",
          note: "The box arrived crushed.",
        },
        { id: "e2", at: hoursAgo(53), actorType: "admin", kind: "admin_requested", note: null },
        { id: "e3", at: hoursAgo(5), actorType: "system", kind: "escalated", note: null },
      ])
    );
    expect(screen.getByText("What has happened on this case")).toBeTruthy();
    expect(screen.getByText("Case opened")).toBeTruthy();
    expect(screen.getByText("The box arrived crushed.")).toBeTruthy();
    expect(screen.getByText("The admin asked the seller for an answer")).toBeTruthy();
    expect(screen.getByText("Handed to an admin")).toBeTruthy();
  });

  it("names the payment provider on the events it wrote, instead of printing nobody", async () => {
    // `provider` is in OrderEventActor and was missing from the log's word list, so
    // every event the payment provider wrote showed a date and a sentence with no one
    // responsible for it - the one thing an audit log exists to say.
    await mount(
      payload({}, [
        { id: "e1", at: hoursAgo(50), actorType: "provider", kind: "refund_settled", note: null },
      ])
    );
    expect(screen.getByText(/Payment provider/)).toBeTruthy();
  });
});

describe("the panel on a decided case", () => {
  it("says a case closed with no refund agreed no money, not that a payout is owed", async () => {
    await mount(
      payload({ decidedAt: hoursAgo(2), decisionOutcome: "no_refund", refundStatus: null })
    );
    expect(
      screen.getByText("This case was closed with no refund: no money was agreed, and nothing is paid by hand.")
    ).toBeTruthy();
    expect(screen.queryByText(/already recorded as paid/)).toBeNull();
    // A decided case has its own control, reopen; a second decision here would be a
    // button that always refuses.
    expect(screen.queryByText("Close this case without paying the buyer")).toBeNull();
  });

  it("keeps the hand-payout screen exactly as it was on a manual_pending case", async () => {
    await mount(
      payload(
        {
          status: "decided",
          refundStatus: "manual_pending",
          decidedAt: hoursAgo(2),
          decisionOutcome: "partial_refund",
          decisionAmountMinor: 45000,
        },
        []
      )
    );
    expect(screen.getByRole("heading", { name: "Refund by hand" })).toBeTruthy();
    expect(
      screen.getByText(/This order's refund was decided by hand and has not been paid out yet/)
    ).toBeTruthy();
    expect(screen.getByText("Amount to pay the buyer")).toBeTruthy();
    expect(screen.getByText(formatEgp(450))).toBeTruthy();
    expect(screen.getByText("I paid this by hand")).toBeTruthy();
  });
});

// Row 1395: the read is on every order-page view now, and its failures are not one thing.
//
// The catch used to draw nothing for all of them, so a refused read (429) or a broken one
// (500) looked exactly like an order with no case - which is the defect the queue exists to
// fix, reachable by two pages of triage once the read started spending a 30-an-hour bucket.
describe("when the case read does not happen", () => {
  it("draws nothing for a 404, because that is an order with no case", async () => {
    getMock.mockRejectedValue({ response: { status: 404 } });
    const { container } = render(
      React.createElement(CaseRefundPanel, {
        orderId: "order-1",
        orderRef: "Order #aaaaaa",
        orderStatus: "Paid",
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.textContent).toBe("");
  });

  it("says the read was refused on a 429, rather than drawing an empty panel", async () => {
    getMock.mockRejectedValue({ response: { status: 429 } });
    render(
      React.createElement(CaseRefundPanel, {
        orderId: "order-1",
        orderRef: "Order #aaaaaa",
        orderStatus: "Paid",
      })
    );
    expect(
      await screen.findByText(/could not be read: too many case reads from this account/i)
    ).toBeTruthy();
    expect(screen.getByText(/not the same as there being no case/i)).toBeTruthy();
  });

  it("says the read failed on anything else, and does not call it no case", async () => {
    getMock.mockRejectedValue({ response: { status: 500 } });
    render(
      React.createElement(CaseRefundPanel, {
        orderId: "order-1",
        orderRef: "Order #aaaaaa",
        orderStatus: "Paid",
      })
    );
    expect(await screen.findByText(/This order.s case could not be read\./i)).toBeTruthy();
    expect(screen.queryByText(/No decision has been made on this case yet/)).toBeNull();
  });
});

it("draws a close refusal under the close control, not past the refund block", async () => {
  // The refusal used to be drawn once, at the foot of the panel. In the reopen state that is the
  // right place - it lands directly under "Yes, reopen the case" - and in the close state it is the
  // wrong one: the close control sits near the top, the foot is under the whole "Refund the rest of
  // the order" block, so an operator who pressed close read the answer to their click about 500px
  // below it, past an action they had not taken. The refusal is per action now, and this asserts
  // the position rather than the presence: the alert has to come before the refund block.
  await mount(payload());
  // `as unknown as` rather than `as any`: the double is a jest mock and this case only needs `post`.
  const http = axiosInstance as unknown as { post: jest.Mock };
  const refusal = "The case was not closed: the seller has not answered yet, so nothing was decided.";
  http.post.mockRejectedValueOnce({ response: { data: { message: refusal } } });

  fireEvent.click(screen.getByText("Close with no refund"));
  fireEvent.click(screen.getByText("Yes, close the case"));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain(refusal);
  // The assertion is containment, not presence: the alert has to be inside the block that holds the
  // close control. Drawn at the panel foot it was outside that block, which is the whole defect -
  // and in a state where a refund block sits between the two, that put it about 500px below the
  // button. The wording is the route's own and untouched by the move: this cut is placement only.
  const closeHeading = screen.getByText("Close this case without paying the buyer");
  expect(closeHeading.parentElement?.contains(alert)).toBe(true);
  // And it comes after the button that raised it, not before the block: "under its button" is the
  // placement the sentence is supposed to have.
  const confirmButton = screen.getByText("Yes, close the case");
  expect(
    Boolean(confirmButton.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);
});
