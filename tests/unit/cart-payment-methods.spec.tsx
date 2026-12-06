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
import { CHECKOUT_PAYMENT_METHODS } from "@packages/utils/payment-method";
import PaymentMethodsPanel from "../../apps/user-ui/src/shared/components/cart/PaymentMethodsPanel";

const html = renderToStaticMarkup(React.createElement(PaymentMethodsPanel));

// Methods a buyer can be told about only if checkout takes them.
const NOT_OFFERED = ["PayPal", "Apple Pay", "Google Pay", "Amazon Pay"];

it("names every method checkout offers", () => {
  for (const method of CHECKOUT_PAYMENT_METHODS) {
    expect(html).toContain(method.label);
  }
  // Both paths are named: card and cash.
  expect(CHECKOUT_PAYMENT_METHODS.map((method) => method.id)).toEqual([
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

it("does not promise more than the 14-day window", () => {
  expect(html).not.toContain("satisfaction is guaranteed");
  expect(html).toContain("within 14 days of purchase");
});

it("makes the refund statement once, under a plain heading", () => {
  expect(html.match(/within 14 days of purchase/g)).toHaveLength(1);
  expect(html).toContain("Payment methods</h4>");
});

it("scopes the money-back guarantee to card payments", () => {
  expect(html).toContain("14 Days Money Back Guarantee (card payments)");
});
