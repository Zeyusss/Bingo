/**
 * @jest-environment jsdom
 */
// The footer used to show one image, payments.png, as "Secure Payments". It
// said nothing the checkout could check, and the image carries brands checkout
// does not take. The footer now lists the same CHECKOUT_PAYMENT_METHODS the
// cart panel and checkout use.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CHECKOUT_PAYMENT_METHODS } from "@packages/utils/payment-method";

jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: { categories: [] } })) },
}));

import Footer from "../../apps/user-ui/src/shared/components/homepage/Footer";

const html = renderToStaticMarkup(React.createElement(Footer));

it("lists every method checkout offers", () => {
  for (const method of CHECKOUT_PAYMENT_METHODS) {
    expect(html).toContain(method.label);
  }
});

it("shows no payments image and names no method checkout cannot take", () => {
  expect(html).not.toContain("payments.png");
  for (const name of ["PayPal", "Apple Pay", "Google Pay", "Amazon Pay"]) {
    expect(html).not.toContain(name);
  }
});

it("keeps contact information without advertising an app or an app-only discount", () => {
  expect(html).toContain("Contact Info");
  expect(html).not.toMatch(/Download Our App|Get 15% off your first purchase|play\.google\.com|apps\.apple\.com/);
});
