/**
 * @jest-environment jsdom
 */
// Two ways the checkout page told a buyer the wrong thing, both recorded from
// the review of the 226 work: a session the page cannot render reported as a
// failed payment, and a 5xx reported either as a failed payment or, worse, in
// the server's own words - "Internal Server Error" - with no way to retry.
import React from "react";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => ({ get: () => "session-1" }),
  useRouter: () => ({ push: mockPush }),
}));
jest.mock("@stripe/stripe-js", () => ({ loadStripe: () => Promise.resolve({}) }));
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
    success: true,
    session: {
      userId: "user-1",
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
  getMock.mockReset();
  postMock.mockReset();
});

describe("row 238 - a session the page cannot render", () => {
  // The server used to hand over whatever was in Redis. The page threw on a
  // session with no sellers or no total, the throw carried no response data, and
  // it landed on "Payment Failed" - about a payment that was never attempted and
  // a payment provider that was never called.
  it("says the checkout has closed when the session has no sellers", async () => {
    getMock.mockResolvedValueOnce({
      data: { success: true, session: { userId: "user-1", totalAmount: 200, sellers: [], cart: [] } },
    });

    render(<CheckoutPage />);

    await waitFor(() => expect(screen.getByText("This checkout has closed")).toBeTruthy());
    expect(screen.getByText(/no longer open, so nothing has been charged/)).toBeTruthy();
    expect(screen.queryByText("Payment Failed")).toBeNull();
    // The intent call is what charges the card; it must not have been reached.
    expect(postMock).not.toHaveBeenCalled();
  });

  it("says the same thing when the response carries no session at all", async () => {
    getMock.mockResolvedValueOnce({ data: { success: true } });

    render(<CheckoutPage />);

    await waitFor(() => expect(screen.getByText("This checkout has closed")).toBeTruthy());
    expect(screen.queryByText("Payment Failed")).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
  });

  // The same shape arriving from the server as a 404 with the terminal code -
  // the route now answers that way itself - must reach the same screen.
  it("says the checkout has closed when the route answers with the terminal code", async () => {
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

    await waitFor(() => expect(screen.getByText("This checkout has closed")).toBeTruthy());
    expect(screen.queryByText("Payment Failed")).toBeNull();
  });
});

describe("row 239 - a 5xx is not a failed payment", () => {
  it("says it could not load the checkout, and retries the same request", async () => {
    getMock.mockRejectedValueOnce({
      response: { status: 500, data: { status: "error", message: "Internal Server Error" } },
    });

    render(<CheckoutPage />);

    await waitFor(() => expect(screen.getByText("We could not load this checkout")).toBeTruthy());
    expect(screen.getByText(/Nothing has been charged/)).toBeTruthy();
    expect(screen.queryByText("Payment Failed")).toBeNull();
    // The server's own words are the middleware's, not a sentence for a buyer.
    expect(screen.queryByText(/Internal Server Error/)).toBeNull();

    // The retry has to actually work: the same verify request, and then the
    // intent, land the buyer on the card form.
    getMock.mockResolvedValueOnce(sessionBody);
    postMock.mockResolvedValueOnce({ data: { clientSecret: "cs_1" } });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(screen.getByText("card form")).toBeTruthy());
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("does not print the server's error text when the intent call answers 5xx, and offers the retry", async () => {
    getMock.mockResolvedValueOnce(sessionBody);
    postMock.mockRejectedValueOnce({
      response: { status: 500, data: { status: "error", message: "Internal Server Error" } },
    });

    render(<CheckoutPage />);

    await waitFor(() =>
      expect(screen.getByText(/could not start the card payment just now/)).toBeTruthy(),
    );
    expect(screen.queryByText(/Internal Server Error/)).toBeNull();
    expect(screen.queryByText("Payment Failed")).toBeNull();

    // The retry re-runs both calls for the same session and the card form appears.
    getMock.mockResolvedValueOnce(sessionBody);
    postMock.mockResolvedValueOnce({ data: { clientSecret: "cs_1" } });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(screen.getByText("card form")).toBeTruthy());
  });
});

// The session can expire with an order nobody paid for, and the checkout page
// can meet that answer at three different calls. Only the intent call used to
// route it; the other two fell through to a generic sentence, which left the
// buyer with no way to the order they have.
describe("a session that expired with an order nobody paid for", () => {
  const orderExists = {
    status: "error",
    message: "This checkout is closed. Your order is here - open it to see its status.",
    code: "checkout_closed_with_order",
    details: { orderId: "order-unpaid" },
  };

  it("sends the buyer to the order when the verify call answers with it", async () => {
    getMock.mockRejectedValueOnce({ response: { status: 409, data: orderExists } });

    render(<CheckoutPage />);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/order/order-unpaid"));
    expect(screen.queryByText(/Something went wrong while preparing your payment/)).toBeNull();
    expect(screen.queryByText("Payment Failed")).toBeNull();
  });

  it("sends the buyer to the order when the cash-on-delivery click answers with it", async () => {
    getMock.mockResolvedValueOnce(sessionBody);
    postMock.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { status: "error", message: "Seller has not completed Stripe Connect onboarding yet." },
      },
    });

    render(<CheckoutPage />);

    const cod = await screen.findByRole("button", { name: "Pay cash on delivery" });
    postMock.mockRejectedValueOnce({ response: { status: 409, data: orderExists } });
    fireEvent.click(cod);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/order/order-unpaid"));
    expect(screen.queryByText(/Could not place the order/)).toBeNull();
  });
});

// The succeeded handler deletes the session key, so a paid buyer who reloads the
// checkout page meets the verify GET, not the intent call. The server answers
// payment_already_succeeded with the order id, and this catch used to fall
// through to "Something went wrong while preparing your payment." - or, before
// the lookup existed, to the gone screen telling them nothing had been charged.
describe("a paid buyer who reloads the checkout page", () => {
  it("opens the order from the verify call instead of the gone screen", async () => {
    getMock.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          status: "error",
          message: "The payment for this order has already gone through.",
          code: "payment_already_succeeded",
          details: { orderId: "order-paid" },
        },
      },
    });

    render(<CheckoutPage />);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/order/order-paid"));
    expect(screen.queryByText("This checkout has closed")).toBeNull();
    expect(screen.queryByText(/Something went wrong while preparing your payment/)).toBeNull();
    expect(screen.queryByText(/nothing has been charged/)).toBeNull();
  });

  // The other code the verify catch routes. Without its own case the `||` could
  // be narrowed to payment_already_succeeded and everything would stay green.
  it("opens the order when the verify call says the payment is still settling", async () => {
    getMock.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          status: "error",
          message: "This payment is still being processed. Check your order in a moment.",
          code: "payment_processing",
          details: { orderId: "order-settling" },
        },
      },
    });

    render(<CheckoutPage />);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/order/order-settling"));
    expect(screen.queryByText(/Something went wrong while preparing your payment/)).toBeNull();
  });
});
