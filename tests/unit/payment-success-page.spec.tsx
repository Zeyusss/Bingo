/**
 * @jest-environment jsdom
 */
// Row 223: the payment-success page treated ?redirect_status=failed as proof that
// no money moved, and told the buyer "You have not been charged for this attempt".
// The parameter is a value anyone can type, and a stale tab carries it too, so a
// payment that landed could be announced as a failed one.
//
// ?method=cod was the same mistake: it decided whether a Pending order counted as
// placed, so a cash buyer arriving without it was shown the "we could not confirm"
// alarm for an order that had been placed.
//
// Every case below is a session whose URL says as little as possible. What the
// buyer is told has to come from the order the server returns - status and
// paymentMethod both.

type Row = {
  id: string;
  sessionId: string;
  status: string;
  paymentMethod?: string;
};

const params: { current: Record<string, string> } = { current: {} };
const push = jest.fn();

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(params.current),
  useRouter: () => ({
    push,
    replace: jest.fn(),
    prefetch: jest.fn(),
    back: jest.fn(),
  }),
}));

const ordersReply: { current: Row[] } = { current: [] };

jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (url: string) =>
      String(url).includes("whatsapp-link")
        ? { data: { url: null } }
        : { data: { orders: ordersReply.current } },
    ),
  },
}));

jest.mock("apps/user-ui/src/store", () => ({
  useStore: { setState: jest.fn(), getState: jest.fn(() => ({})) },
}));

jest.mock("canvas-confetti", () => ({ __esModule: true, default: jest.fn() }));

import React from "react";
import { render, waitFor, cleanup } from "@testing-library/react";
import PaymentSuccessPage from "../../apps/user-ui/src/app/(routes)/payment-success/page";

const SESSION = "cs_test_row223";
const OTHER = "cs_test_row223_second";
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  params.current = { sessionId: SESSION };
  ordersReply.current = [];
});

afterEach(() => {
  cleanup();
  push.mockClear();
});

describe("payment-success: the order decides, not the URL", () => {
  it("renders success when the session's card order is Paid, even when the URL says failed", async () => {
    params.current = { sessionId: SESSION, redirect_status: "failed" };
    ordersReply.current = [
      { id: "ord_paid", sessionId: SESSION, status: "Paid", paymentMethod: "Credit Card" },
    ];
    render(<PaymentSuccessPage />);
    await waitFor(() => expect(text()).toContain("Payment Successful"));
    expect(text()).not.toContain("You have not been charged");
  });

  it("keeps looking, and never claims the buyer was not charged, when no order exists yet", async () => {
    params.current = { sessionId: SESSION, redirect_status: "failed" };
    ordersReply.current = [];
    render(<PaymentSuccessPage />);
    await waitFor(() => expect(text()).toContain("We are checking your payment"));
    expect(text()).not.toContain("You have not been charged");
  });

  it("says the payment may already have been taken when the webhook has not confirmed the card order", async () => {
    params.current = { sessionId: SESSION, redirect_status: "failed" };
    ordersReply.current = [
      {
        id: "ord_pending",
        sessionId: SESSION,
        status: "pending_payment",
        paymentMethod: "Credit Card",
      },
    ];
    render(<PaymentSuccessPage />);
    await waitFor(() => expect(text()).toContain("We are checking your payment"));
    expect(text()).not.toContain("You have not been charged");
  });

  it("reads a cash order as placed from its own row, with nothing in the URL about the method", async () => {
    // No method= and no redirect_status: the row is the only evidence there is.
    params.current = { sessionId: SESSION };
    ordersReply.current = [
      {
        id: "ord_cod",
        sessionId: SESSION,
        status: "Pending",
        paymentMethod: "Cash on Delivery",
      },
    ];
    render(<PaymentSuccessPage />);
    await waitFor(() => expect(text()).toContain("Order Placed"));
    // Neutral about future payment: a Pending cash order may already be remitted, and the
    // page cannot tell from the buyer's payload.
    expect(text()).toContain("cash-on-delivery order");
    expect(text()).not.toContain("You will pay in cash");
  });

  it("says it could not confirm a cancelled order instead of failing the payment", async () => {
    params.current = { sessionId: SESSION };
    ordersReply.current = [
      { id: "ord_cancel", sessionId: SESSION, status: "Cancelled", paymentMethod: "Credit Card" },
    ];
    render(<PaymentSuccessPage />);
    await waitFor(() => expect(text()).toContain("We could not confirm this payment"));
  });

  it("does not carry the first session's success into a second checkout in the same tab", async () => {
    params.current = { sessionId: SESSION };
    ordersReply.current = [
      { id: "ord_first", sessionId: SESSION, status: "Paid", paymentMethod: "Credit Card" },
    ];
    const { rerender } = render(<PaymentSuccessPage />);
    await waitFor(() => expect(text()).toContain("Payment Successful"));

    // The buyer starts a second checkout in the same tab: same component, new session.
    params.current = { sessionId: OTHER };
    ordersReply.current = [
      {
        id: "ord_second",
        sessionId: OTHER,
        status: "pending_payment",
        paymentMethod: "Credit Card",
      },
    ];
    rerender(<PaymentSuccessPage />);
    await waitFor(() => expect(text()).toContain("We are checking your payment"));
    expect(text()).not.toContain("Payment Successful");
  });
});
