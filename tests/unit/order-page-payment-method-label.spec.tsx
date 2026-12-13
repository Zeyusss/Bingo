/**
 * @jest-environment jsdom
 */
// "Payment Status" used to sit on the fulfilment word. The money block renders one arm when
// the payload carries a derived money state and another when it does not, and the second arm
// printed `refundWord ?? orderStatusLabel(order.status)` - so an order with no state, which
// is most of them (136 of 196 have no order_events rows), showed the parcel's stage under a
// label about the money. A delivered, unpaid cash-on-delivery order read "Payment Status
// Pending", and a delivered card order read "Payment Status Delivered".
//
// What the block may say without a money state is what the payload knows about the payment:
// the method. Nothing else. The fulfilment stage is already stated at the top of the page, so
// nothing is lost by it leaving this block, and an order with no method shows no line rather
// than an empty label.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0f0f0f0f0f0f0f0f0f0" }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@packages/utils/currency", () => ({
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { MONEY_STATEMENT_FOR_STATUS, ORDER_STATUSES } from "@packages/utils/order-status";

const answerWith = (over: Record<string, any>) => {
  getMock.mockImplementation(async (url: string) => {
    if (url.includes("help-request")) {
      throw Object.assign(new Error("Case bucket limited"), { response: { status: 429 } });
    }
    return {
      data: {
        order: {
          id: "64b7f0f0f0f0f0f0f0f0f0f0",
          status: "Paid",
          deliveryStatus: "Delivered",
          total: 200,
          items: [],
          createdAt: new Date(Date.now() - 20 * 86400000).toISOString(),
          orderSupport: {
            action: "none", closesAt: null, refundLimitAt: null, sellerNotifiedAt: null,
            caseUnlockedAt: null, caseState: null, reportedAt: null,
          },
          ...over,
        },
      },
    };
  });
};

const moneyBlock = () => screen.getByTestId("money-block");

afterEach(cleanup);

it("shows the payment method on an order with no money state, not the parcel's stage", async () => {
  answerWith({ paymentMethod: "Credit Card", status: "Delivered" });
  render(<OrderPage />);

  await waitFor(() => expect(moneyBlock()).toBeTruthy());
  expect(moneyBlock().textContent).toContain("Payment method");
  expect(moneyBlock().textContent).toContain("Credit Card");
  // The claim this replaces, on the same payload.
  expect(moneyBlock().textContent).not.toContain("Payment Status");
  expect(moneyBlock().textContent).not.toContain("Delivered");
});

it("says cash on delivery in the buyer's words, not the stored token", async () => {
  answerWith({ paymentMethod: "Cash on Delivery", status: "Pending", deliveryStatus: "Delivered" });
  render(<OrderPage />);

  await waitFor(() => expect(moneyBlock()).toBeTruthy());
  expect(moneyBlock().textContent).toContain("Payment method");
  expect(moneyBlock().textContent).toContain("Cash on Delivery");
  // Cash on delivery is a payment that has not been collected yet, so "Pending" is the money
  // fact here rather than a parcel word, and the block says both things.
  expect(moneyBlock().textContent).toContain("Payment Status");
  expect(moneyBlock().textContent).toContain("Pending");
  // What it must not say is that the money arrived, or that the parcel moved.
  expect(moneyBlock().textContent).not.toContain("Paid");
  expect(moneyBlock().textContent).not.toContain("Delivered");
});

it("renders no payment line at all when the payload carries no method", async () => {
  // An empty label is worse than a missing line: "Payment method" with nothing after it
  // reads as a payment the page failed to describe.
  answerWith({ paymentMethod: null, status: "Delivered" });
  render(<OrderPage />);

  await waitFor(() => expect(moneyBlock()).toBeTruthy());
  expect(moneyBlock().textContent).not.toContain("Payment method");
  expect(moneyBlock().textContent).not.toContain("Payment Status");
});

// The status's money meaning, which is the half the first cut of this fix took with it: a
// buyer on an unpaid order read a method and a total and nothing about whether they owed
// anything, because "Waiting for payment" had been a status label rather than a money word.
it("keeps the money word an unpaid order's status carries", async () => {
  answerWith({ status: "pending_payment", paymentMethod: "Credit Card" });
  render(<OrderPage />);

  await waitFor(() => expect(moneyBlock()).toBeTruthy());
  expect(moneyBlock().textContent).toContain("Payment Status");
  expect(moneyBlock().textContent).toContain("Waiting for payment");
  // Both facts, on one order: what the money did, and how it was to be paid.
  expect(moneyBlock().textContent).toContain("Payment method");
  expect(moneyBlock().textContent).toContain("Credit Card");
});

it("says nothing will be taken on an abandoned checkout, and still names the method", async () => {
  answerWith({ status: "abandoned", paymentMethod: "Credit Card" });
  render(<OrderPage />);

  await waitFor(() => expect(moneyBlock()).toBeTruthy());
  expect(moneyBlock().textContent).toContain("Closed without payment");
  expect(moneyBlock().textContent).toContain("Credit Card");
});

it("says paid on a paid order, beside the method", async () => {
  answerWith({ status: "Paid", paymentMethod: "Credit Card" });
  render(<OrderPage />);

  await waitFor(() => expect(moneyBlock()).toBeTruthy());
  expect(moneyBlock().textContent).toContain("Payment Status");
  expect(moneyBlock().textContent).toContain("Paid");
  expect(moneyBlock().textContent).toContain("Payment method");
});

// The map is exhaustive over the enum, so the question "what does this status say about
// money" is answered for every status that exists rather than for the ones somebody
// remembered. Pinning the membership is what holds that: a status added to ORDER_STATUSES
// without a decision here fails to compile, and a key dropped from the map fails this.
it("answers the money question for every status the enum carries", () => {
  expect(Object.keys(MONEY_STATEMENT_FOR_STATUS).sort()).toEqual([...ORDER_STATUSES].sort());
  // The three the fix turns on, so a silent edit to any of them reds here.
  expect(MONEY_STATEMENT_FOR_STATUS.pending_payment).toBe("Waiting for payment");
  expect(MONEY_STATEMENT_FOR_STATUS.abandoned).toBe("Closed without payment");
  // Cash on delivery before the door is paid: the money has not arrived, so this is a money
  // word and not a parcel one, which is why it stays while `Delivered` does not.
  expect(MONEY_STATEMENT_FOR_STATUS.Pending).toBe("Pending");
});
