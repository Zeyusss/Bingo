/**
 * @jest-environment jsdom
 */
// The footer used to show one image, payments.png, as "Secure Payments". It
// said nothing the checkout could check, and the image carries brands checkout
// does not take. The footer now lists the same CHECKOUT_PAYMENT_METHODS the
// cart panel and checkout use.
import { act, render, screen } from "@testing-library/react";
import { hrefIsServed } from "@packages/utils/spec-tree";
import { join } from "path";

const USER_APP = join(__dirname, "../../apps/user-ui/src/app");
import { renderToStaticMarkup } from "react-dom/server";
import { checkoutPaymentMethods } from "@packages/utils/payment-method";

jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: { categories: [] } })) },
}));

import axiosInstance from "../../apps/user-ui/src/utils/axiosInstance";
import Footer from "../../apps/user-ui/src/shared/components/homepage/Footer";
import { CashFlagProvider } from "../../apps/user-ui/src/shared/components/homepage/cash-flag-context";

// Row 325: the flag is the root layout's now, not a prop, so a case states the value it is about by
// wrapping the footer in the provider - the same way the layout does for a real page.
const withFlag = (cashEnabled: boolean) => (
  <CashFlagProvider value={cashEnabled}>
    <Footer />
  </CashFlagProvider>
);

// Row 325: the footer draws what the route's server component told it this deploy takes. The
// fixture here is the flag on, which is the shape every existing case was written against; the
// off case has its own assertion below.
const html = renderToStaticMarkup(withFlag(true));

it("lists every method checkout offers", () => {
  for (const method of checkoutPaymentMethods(true, true)) {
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

const getCategories = jest.mocked(axiosInstance.get);

it("does not show a category heading when the request returns no categories", async () => {
  getCategories.mockResolvedValueOnce({ data: { categories: [] } });
  await act(async () => { render(withFlag(true)); });
  expect(getCategories).toHaveBeenCalledWith("/product/api/categories-with-count");
  expect(screen.queryByRole("heading", { name: "Shop Categories" })).toBeNull();
});

it("links to real categories when the request returns them", async () => {
  getCategories.mockResolvedValueOnce({ data: { categories: [
    { name: "Home & Living", count: 3 },
    { name: "Garden & Outdoor", count: 2 },
  ] } });
  render(withFlag(true));
  const garden = await screen.findByRole("link", { name: "Garden & Outdoor" });
  expect(garden.getAttribute("href")).toBe("/products?categories=Garden%20%26%20Outdoor");
  // A category link is only useful while /products is a page this app serves; the query string
  // is the filter, not the destination.
  expect(hrefIsServed(USER_APP, garden.getAttribute("href"))).toBe(true);
  const home = screen.getByRole("link", { name: "Home & Living" });
  expect(home.getAttribute("href")).toBe("/products?categories=Home%20%26%20Living");
  // The same check as the link above, for the same reason: the first category's destination was
  // asserted as a string only, so a 404 for it passed.
  expect(hrefIsServed(USER_APP, home.getAttribute("href"))).toBe(true);
  expect(screen.queryByRole("link", { name: "Jewelry" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Shop Categories" })).toBeTruthy();
});

it("uses the local year when Cairo is already in January and UTC is not", () => {
  const newYearInCairo = new Date("2031-12-31T23:30:00Z");
  const cairoYear = new Intl.DateTimeFormat("en", { year: "numeric", timeZone: "Africa/Cairo" });
  jest.useFakeTimers().setSystemTime(newYearInCairo);
  // Jest runs in UTC. Simulate the browser's local getter without changing UTC.
  const localYear = jest.spyOn(Date.prototype, "getFullYear").mockImplementation(function (this: Date) {
    return Number(cairoYear.format(this));
  });
  try {
    expect(new Date().getUTCFullYear()).toBe(2031);
    expect(new Date().getFullYear()).toBe(2032);
    expect(renderToStaticMarkup(withFlag(true))).toContain("© 2032");
  } finally {
    localYear.mockRestore();
    jest.useRealTimers();
  }
});

it("lists only the card when the deploy has cash off", () => {
  // Row 325: the flag reaches this surface. With it off the footer must not name a method the
  // order service refuses at the last step.
  const off = renderToStaticMarkup(withFlag(false));
  expect(off).toContain("Card payment (Stripe)");
  expect(off).not.toContain("Cash on delivery");
});
