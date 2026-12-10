/**
 * @jest-environment jsdom
 */
// The panel's state belongs to the order it is showing, and it is keyed by that order.
//
// The panel holds per-order state - the case row, the read's own state, the loading flag -
// and the page mounted it without a key, so one instance survived navigation between order
// pages. Two things followed from that, both driven on the review of #1395:
//
//   - order A's read came back 429 and order B's read succeeded, and the page still drew A's
//     error banner and never B's case: one refused read turned every order page in that tab
//     into the banner until a reload;
//   - order A's case, with its two decision controls, was still drawn under order B's
//     reference while B loaded, so a click in that window acted on the previous order's case.
//
// The fix is a key at the mount, so the state is per-order by construction rather than by
// remembering to reset each field. This spec drives the navigation that produced it.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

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
let mockCurrentId = "o1";
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: mockCurrentId }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";
import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  mockCurrentId = "o1";
});

const order = (id: string) => ({
  id,
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 500,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
});

const caseFor = (id: string) => ({
  data: {
    case: {
      id: `case-${id}`,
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
});

it("does not carry one order's refused read onto the next order", async () => {
  getMock.mockImplementation((url: string) => {
    const target = String(url);
    if (target.includes("/order/api/cases/")) {
      // o1's read is refused; o2's answers.
      return target.endsWith("o1")
        ? Promise.reject({ response: { status: 429 } })
        : Promise.resolve(caseFor("o2"));
    }
    const id = target.split("/").pop() as string;
    return Promise.resolve({ data: { order: order(id) } });
  });

  const { rerender } = render(React.createElement(OrderPage));
  // The refused read says so rather than drawing an empty panel.
  await screen.findByText(/too many case reads from this account/i);

  // The admin moves to another order in the same tab.
  mockCurrentId = "o2";
  rerender(React.createElement(OrderPage));

  // The new order's case is drawn, and the previous order's banner is gone with the
  // instance that held it.
  await waitFor(() => expect(screen.getByText("Case on this order")).toBeTruthy());
  expect(screen.queryByText(/too many case reads from this account/i)).toBeNull();
});

it("does not leave the previous order's decision controls on screen", async () => {
  getMock.mockImplementation((url: string) => {
    const target = String(url);
    if (target.includes("/order/api/cases/")) {
      return target.endsWith("o1")
        ? Promise.resolve(caseFor("o1"))
        : new Promise(() => { /* o2's read never answers */ });
    }
    const id = target.split("/").pop() as string;
    return Promise.resolve({ data: { order: order(id) } });
  });

  const { rerender } = render(React.createElement(OrderPage));
  await screen.findByText("Case on this order");
  // o1's undecided case offers its two closes.
  expect(screen.getByText("Close with no refund")).toBeTruthy();

  mockCurrentId = "o2";
  rerender(React.createElement(OrderPage));

  // o2's read has not answered, so there is no case to decide - and o1's controls are not
  // left behind under o2's reference for a click to land on.
  await waitFor(() => expect(screen.queryByText("Close with no refund")).toBeNull());
});

// Why the page keys it, at the level where the state lives.
//
// The panel keeps the read's outcome in its own state, so the same instance shown a second
// order keeps the first order's answer. The page keys the panel by order id, which is what
// makes that state per-order by construction; this case pins the hazard the key removes, so
// that a future change that drops the key has a failing assertion to explain rather than a
// comment to ignore.
it("a panel instance shown a second order keeps the first order's refused read", async () => {
  getMock.mockImplementation((url: string) =>
    String(url).endsWith("o1")
      ? Promise.reject({ response: { status: 429 } })
      : Promise.resolve(caseFor("o2"))
  );

  const { rerender } = render(
    React.createElement(CaseRefundPanel, {
      orderId: "o1",
      orderRef: "Order #aaaaaa",
      orderStatus: "Paid",
    })
  );
  await screen.findByText(/too many case reads from this account/i);

  // The same instance, a different order: without a key this is what the admin would see.
  rerender(
    React.createElement(CaseRefundPanel, {
      orderId: "o2",
      orderRef: "Order #bbbbbb",
      orderStatus: "Paid",
    })
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(screen.getByText(/too many case reads from this account/i)).toBeTruthy();
});
