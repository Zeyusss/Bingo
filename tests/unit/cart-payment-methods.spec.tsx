/**
 * @jest-environment jsdom
 */
// The cart's payment panel.
//
// It used to show a "payment methods" image carrying PayPal, Apple Pay and
// Google Pay, and the line "We accept PayPal, Visa, Mastercard, Stripe, and
// Apple Pay", right beside the button that starts a checkout which takes a
// Stripe card or cash on delivery and nothing else. The panel now renders the
// list checkout actually offers, and this spec fails if it names a method that
// is not in that list.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { checkoutPaymentMethods } from "@packages/utils/payment-method";
import PaymentMethodsPanel from "../../apps/user-ui/src/shared/components/cart/PaymentMethodsPanel";

// Row 325: the panel draws what the route's server component read. The flag on is the shape the
// cases below were written against; the off case is at the end of the file.
const html = renderToStaticMarkup(React.createElement(PaymentMethodsPanel, { cashEnabled: true }));

// Methods a buyer can be told about only if checkout takes them.
const NOT_OFFERED = ["PayPal", "Apple Pay", "Google Pay", "Amazon Pay"];

it("names every method checkout offers", () => {
  for (const method of checkoutPaymentMethods(true, true)) {
    expect(html).toContain(method.label);
  }
  // Both paths are named: card and cash.
  expect(checkoutPaymentMethods(true, true).map((method) => method.id)).toEqual([
    "card",
    "cash",
  ]);
});

it("names no method checkout cannot take", () => {
  for (const method of NOT_OFFERED) {
    expect(html).not.toContain(method);
  }
  // The old copy listed these two card brands as if the panel could promise
  // them; the panel now describes the processor, not a brand list.
  expect(html).not.toMatch(/We accept/i);
});

it("scopes the encryption claim to the card path", () => {
  expect(html).toContain("processed by Stripe");
  expect(html).toContain("Cash on delivery orders have no");
  // The old line promised encryption on a path where nothing is sent.
  expect(html).not.toContain("Your payment information is encrypted");
});

// The panel used to carry "14 Days Money Back Guarantee (card payments):
// Refund requests are accepted within 14 days of purchase". A return window
// belongs to the item and is counted from delivery, and this screen cannot see
// either, so the promise is gone rather than scoped; these three cases fail if
// a window or a guarantee comes back.
it("promises no return window", () => {
  expect(html).not.toContain("satisfaction is guaranteed");
  expect(html).not.toMatch(/\b14[- ]days?\b/i);
  expect(html).not.toMatch(/money back guarantee/i);
});

it("makes the refund statement once, under a plain heading", () => {
  expect(html.match(/case by case/g)).toHaveLength(1);
  expect(html).toContain("Payment methods</h4>");
});

it("scopes the refund route to the report the buyer can actually make", () => {
  expect(html).toContain("report the problem from the order page");
  expect(html).not.toContain("open a case from the order");
  expect(html).not.toMatch(/within \d+ days/i);
});

it("names only the card when the deploy has cash off", () => {
  // Row 325: a deploy with ENABLE_COD=false refuses cash at the last step, so the panel must not
  // offer it. This is the case a wrapper that forgot to pass the flag fails.
  const off = renderToStaticMarkup(React.createElement(PaymentMethodsPanel, { cashEnabled: false }));
  expect(off).toContain("Card payment (Stripe)");
  expect(off).not.toContain("Cash on delivery");
});
