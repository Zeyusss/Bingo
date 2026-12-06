/**
 * @jest-environment jsdom
 */
// The checkout page asks the server to start a card payment and, until now,
// threw away whatever the server said when it refused: a specific instruction
// reached the buyer as one generic line. This drives the real page and looks at
// the screen.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => ({ get: () => "session-1" }),
  useRouter: () => ({ push: mockPush }),
}));
jest.mock("@stripe/stripe-js", () => ({
  loadStripe: () => Promise.resolve({}),
}));
jest.mock("@stripe/react-stripe-js", () => ({
  __esModule: true,
  Elements: ({ children }: any) => children,
}));
jest.mock("apps/user-ui/src/shared/components/checkout/checkoutForm", () => ({
  __esModule: true,
  default: () => <div>card form</div>,
}));
jest.mock("apps/user-ui/src/shared/components/checkout/orderSummary", () => ({
  __esModule: true,
  default: () => <div>order summary</div>,
}));

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
  },
}));

import CheckoutPage from "../../apps/user-ui/src/app/(routes)/checkout/page";

const sessionBody = {
  data: {
    session: {
      totalAmount: 200,
      sellers: [{ stripeAccountId: "acct_1" }],
      cart: [],
      coupon: null,
    },
  },
};

afterEach(cleanup);

beforeEach(() => {
  mockPush.mockClear();
  getMock.mockResolvedValue(sessionBody);
});

it("shows the server's own sentence when card payment cannot start", async () => {
  postMock.mockRejectedValue({
    response: {
      status: 409,
      data: { status: "error", message: "This checkout has closed. Please start again from your cart." },
    },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(
      screen.getByText("This checkout has closed. Please start again from your cart."),
    ).toBeTruthy(),
  );
  // The generic line would tell them cash on delivery is still available on a
  // checkout that has closed, and would bury the one instruction that helps.
  expect(
    screen.queryByText(/Card payment is not available for this order right now/),
  ).toBeNull();
});

// Already paid: the money is taken, so the payment form must not open. The
// server sends the order id with the refusal and the page opens the order.
it("opens the order instead of the payment form when the payment already went through", async () => {
  postMock.mockRejectedValue({
    response: {
      status: 409,
      data: {
        status: "error",
        message: "The payment for this order has already gone through.",
        code: "payment_already_succeeded",
        details: { orderId: "64b7f0f0f0f0f0f0f0f0f0f0" },
      },
    },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith("/order/64b7f0f0f0f0f0f0f0f0f0f0"),
  );
});

// A closed checkout cannot take cash either: the button used to stay on screen
// under the sentence that said the checkout was closed, and clicking it
// answered "No pending order found for this session."
it("does not offer cash on delivery on a checkout the server closed", async () => {
  postMock.mockRejectedValue({
    response: {
      status: 409,
      data: {
        status: "error",
        message: "This checkout has closed. Please start again from your cart.",
        code: "checkout_closed",
      },
    },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(
      screen.getByText("This checkout has closed. Please start again from your cart."),
    ).toBeTruthy(),
  );
  expect(screen.queryByText("Pay cash on delivery")).toBeNull();
});

// Any other refusal leaves the session alive, and cash is still a real option.
it("keeps cash on delivery when the refusal is not about the checkout closing", async () => {
  postMock.mockRejectedValue({
    response: {
      status: 400,
      data: { status: "error", message: "This seller cannot receive card payments yet. Please choose cash on delivery." },
    },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(screen.getByText("Pay cash on delivery")).toBeTruthy(),
  );
});

it("falls back to its own sentence when the server gave none", async () => {
  postMock.mockRejectedValue({ response: { status: 500, data: {} } });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(
      screen.getByText(/Card payment is not available for this order right now/),
    ).toBeTruthy(),
  );
});
