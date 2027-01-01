/**
 * @jest-environment jsdom
 */
// The checkout page asks the server to start a card payment and, until now,
// threw away whatever the server said when it refused: a specific instruction
// reached the buyer as one generic line. This drives the real page and looks at
// the screen.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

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
    // Row 289: the verify route is a POST now, because its handler slides or
    // deletes the checkout session and a GET was a write behind the verb the
    // origin backstop skips. Its response is still driven through getMock, which
    // every case below already sets up for that call, so the intent call stays
    // distinguishable as postMock.
    post: (...args: any[]) =>
      String(args[0]).includes("verify-payment-session")
        ? getMock(...args)
        : postMock(...args),
  },
}));

// A key before the page, so the card form and its retry can mount: see the file.
import "./support/checkout-stripe-key";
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
  // Call history is per test: a count asserted below must not include the
  // requests the tests before it made.
  postMock.mockClear();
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
  expect(screen.queryByRole("button", { name: /cash on delivery/i })).toBeNull();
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
    expect(screen.getByRole("button", { name: /cash on delivery/i })).toBeTruthy(),
  );
});

// The session this page was opened for is gone: expired, or evicted between
// requests. Nothing was charged, so "Payment Failed" is a false statement about
// money that was never taken - and it is the one line a buyer would remember.
it("says the checkout has closed, not that the payment failed, when the session is gone", async () => {
  getMock.mockRejectedValueOnce({
    response: {
      status: 404,
      data: {
        status: "error",
        message: "This checkout is no longer open, so nothing has been charged. Please start again from your cart.",
        code: "checkout_session_gone",
      },
    },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(screen.getByText(/no longer open, so nothing has been charged/)).toBeTruthy(),
  );
  expect(screen.queryByText("Payment Failed")).toBeNull();
  // Cash on delivery cannot work on a session that does not exist either.
  expect(screen.queryByRole("button", { name: /cash on delivery/i })).toBeNull();
});

// The screen is guarded on the state being non-empty, so a refusal that carries
// the code and no message used to set null and fall straight through: no card
// form, no closed screen, nothing to read. The server sends the sentence today,
// and the page now has its own copy of it rather than trusting that it will.
it("still says the checkout has closed when the refusal carried the code and no message", async () => {
  getMock.mockRejectedValueOnce({
    response: {
      status: 404,
      data: { status: "error", code: "checkout_session_gone" },
    },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(screen.getByText(/no longer open, so nothing has been charged/)).toBeTruthy(),
  );
  expect(screen.queryByText("Payment Failed")).toBeNull();
  expect(screen.queryByRole("button", { name: /cash on delivery/i })).toBeNull();
});

// The retry is only offered for a hold that could not be extended. If the session
// has gone by the time it runs, the buyer gets the same sentence rather than a
// failed payment - the retry used to turn an honest refusal into that lie.
it("says the checkout has closed when the retry finds the session gone", async () => {
  postMock.mockRejectedValueOnce({
    response: {
      status: 503,
      data: {
        status: "error",
        message: "We could not hold this checkout open, so nothing has been charged. Please try again in a moment.",
        code: "checkout_not_held",
      },
    },
  });
  getMock.mockResolvedValueOnce(sessionBody).mockRejectedValueOnce({
    response: {
      status: 404,
      data: {
        status: "error",
        message: "This checkout is no longer open, so nothing has been charged. Please start again from your cart.",
        code: "checkout_session_gone",
      },
    },
  });

  render(<CheckoutPage />);

  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

  await waitFor(() =>
    expect(screen.getByText(/no longer open, so nothing has been charged/)).toBeTruthy(),
  );
  expect(screen.queryByText("Payment Failed")).toBeNull();
});

// A 5xx is not a refusal and it has no sentence of its own: the error middleware
// answers "Internal Server Error", which is not something to print at a buyer.
// Nothing was charged, so the page says that and offers the retry.
it("says nothing was charged and offers a retry when the server fails", async () => {
  postMock.mockRejectedValue({
    response: { status: 500, data: { status: "error", message: "Internal Server Error" } },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(screen.getByText(/could not start the card payment just now/)).toBeTruthy(),
  );
  expect(screen.queryByText(/Internal Server Error/)).toBeNull();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

// A 4xx that carries no message is still a refusal, so it keeps the page's own
// sentence and is not given a retry.
it("falls back to its own sentence when a refusal carries no message", async () => {
  postMock.mockRejectedValue({ response: { status: 400, data: {} } });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(
      screen.getByText(/Card payment is not available for this order right now/),
    ).toBeTruthy(),
  );
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

// The server could not hold the checkout open. Nothing was charged and the
// session is alive, so the sentence used to sit on the page with nothing behind
// it: the effect is keyed on the session id, so nothing ever asked again.
it("offers a retry when the checkout could not be held", async () => {
  postMock.mockRejectedValue({
    response: {
      status: 503,
      data: {
        status: "error",
        message: "We could not hold this checkout open, so nothing has been charged. Please try again in a moment.",
        code: "checkout_not_held",
      },
    },
  });

  render(<CheckoutPage />);

  const retry = await screen.findByRole("button", { name: "Try again" });
  // The session is alive and nothing was charged, so cash on delivery is still a
  // real option next to the retry.
  expect(screen.getByRole("button", { name: /cash on delivery/i })).toBeTruthy();

  postMock.mockResolvedValue({ data: { clientSecret: "secret_1" } });
  fireEvent.click(retry);

  await waitFor(() => expect(screen.getByText("card form")).toBeTruthy());
  expect(postMock).toHaveBeenCalledTimes(2);
});

// The verify call can refuse the same way. That used to fall into the generic
// catch and render "Payment Failed" over a payment that was never attempted.
it("does not call a payment failed when the checkout could not be held", async () => {
  getMock.mockRejectedValue({
    response: {
      status: 503,
      data: {
        status: "error",
        message: "We could not hold this checkout open, so nothing has been charged. Please try again in a moment.",
        code: "checkout_not_held",
      },
    },
  });

  render(<CheckoutPage />);

  await waitFor(() =>
    expect(screen.getByText(/could not hold this checkout open/)).toBeTruthy(),
  );
  expect(screen.queryByText("Payment Failed")).toBeNull();
  expect(postMock).not.toHaveBeenCalled();
});
