/**
 * @jest-environment jsdom
 */
// The card form's panel, and the one thing it must never do again: declare a sale it
// has not seen.
//
// The call passes no `redirect`, so it takes Stripe's `redirect: 'always'` overload
// and its return type is `Promise<never | { error: StripeError }>` - one member. A
// confirmed payment navigates the browser to return_url and the promise never
// resolves; the only way it resolves is an error. So the panel's old
// "Payment Successful!" could not be reached in the real flow either: the bug was
// latent rather than live, and what this pins is that the panel cannot say it at all.
//
// The branch below is DEFENSIVE AND UNREACHABLE. It covers a resolution with no error,
// which the types say cannot happen. It is here so that if a later change makes the
// promise resolve (a redirect of 'if_required' would), the panel says something true
// instead of assuming the money was taken. No buyer sees these words today.
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { hrefIsServed } from "@packages/utils/spec-tree";
import { join } from "path";

const USER_APP = join(__dirname, "../../apps/user-ui/src/app");
import fs from "fs";
import path from "path";

const confirmPayment = jest.fn();
jest.mock("@stripe/react-stripe-js", () => ({
  __esModule: true,
  useStripe: () => ({ confirmPayment: (...args: any[]) => confirmPayment(...args) }),
  useElements: () => ({}),
  PaymentElement: () => <div data-testid="payment-element" />,
}));

import CheckoutForm from "../../apps/user-ui/src/shared/components/checkout/checkoutForm";

const pay = () => fireEvent.click(screen.getByRole("button", { name: /Pay Now/ }));

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("never says the payment succeeded, from any return", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../apps/user-ui/src/shared/components/checkout/checkoutForm.tsx"),
    "utf8"
  );
  // The claim itself is gone, and so is the state that carried it.
  expect(source).not.toContain("Payment Successful");
  expect(source).not.toContain('"success"');
});

it("sends the buyer to the page that answers the question, not to a tab key that does not exist", async () => {
  // Defensive: the types say this resolution cannot happen (see the header).
  confirmPayment.mockResolvedValue({});

  render(<CheckoutForm clientSecret="cs_1" sessionId="sess_1" />);
  pay();

  await screen.findByText(/We could not confirm this payment/);
  const href = screen.getByRole("link").getAttribute("href") ?? "";
  // The session id travels with them: that page answers from this session's orders.
  expect(href).toBe(`/payment-success?sessionId=sess_1`);
  // And the destination is a route this app actually has. The old href pointed at
  // /profile?tab=Orders, where the profile page's tab keys are its labels
  // ("My Orders") and the content area has no fallback, so a buyer landed on an
  // empty page - a link that opens nothing, which no string equality would catch.
  // The check reads the app's route list rather than one page path: a page can move to
  // another route group, and a path that no longer exists says nothing about whether the
  // href a buyer follows lands anywhere. This is the shape `hrefIsServed` generalises -
  // it was written here first, by hand, for this one link.
  expect(hrefIsServed(USER_APP, href)).toBe(true);
  expect(screen.queryByText(/success/i)).toBeNull();
});

it("still warns without a link when there is no session id to carry", async () => {
  confirmPayment.mockResolvedValue({});

  render(<CheckoutForm clientSecret="cs_1" sessionId={null} />);
  pay();

  await screen.findByText(/We could not confirm this payment/);
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByText(/Check your orders/)).toBeTruthy();
  expect(screen.queryByText(/undefined/)).toBeNull();
});

it("still reports a refused card as a failure, and says nothing about success", async () => {
  confirmPayment.mockResolvedValue({ error: { message: "Your card was declined." } });

  render(<CheckoutForm clientSecret="cs_1" sessionId="sess_1" />);
  pay();

  await screen.findByText("Payment failed. Please try again.");
  expect(screen.getByText("Your card was declined.")).toBeTruthy();
  expect(screen.queryByText(/success/i)).toBeNull();
});
