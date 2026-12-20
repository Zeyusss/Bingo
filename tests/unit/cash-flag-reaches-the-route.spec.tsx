/**
 * @jest-environment jsdom
 */
// Row 325: the environment switch has to reach what a buyer sees.
//
// The first version of this cut proved the components drew what their prop said, and the reviewer
// showed what that misses: passing `cashEnabled={true}` to Footer from the cart body, or `true`
// instead of cashOnDeliveryEnabled(process.env.ENABLE_COD) from the route, left every case green.
// Nothing tied the environment to the screen. So these cases go through the route: the client body
// is replaced by a stub that prints the prop it was handed, and the page is rendered twice - once
// with ENABLE_COD=false and once with it unset. A wrapper that forgets the prop, or passes a
// literal, fails here rather than shipping a cash button on a deploy that refuses cash.
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("../../apps/user-ui/src/app/(routes)/cart/CartClient", () => ({
  __esModule: true,
  default: ({ cashEnabled }: { cashEnabled?: boolean }) => (
    <span>{`cart:${String(cashEnabled)}`}</span>
  ),
}));
jest.mock("../../apps/user-ui/src/app/(routes)/checkout/CheckoutClient", () => ({
  __esModule: true,
  default: ({ cashEnabled }: { cashEnabled?: boolean }) => (
    <span>{`checkout:${String(cashEnabled)}`}</span>
  ),
}));
jest.mock("../../apps/user-ui/src/app/(routes)/policies/buyer-policy/BuyerPolicyClient", () => ({
  __esModule: true,
  default: ({ cashEnabled }: { cashEnabled?: boolean }) => (
    <span>{`policy:${String(cashEnabled)}`}</span>
  ),
}));

import CartPage from "../../apps/user-ui/src/app/(routes)/cart/page";
import CheckoutPage from "../../apps/user-ui/src/app/(routes)/checkout/page";
import PolicyPage from "../../apps/user-ui/src/app/(routes)/policies/buyer-policy/page";

const original = process.env.ENABLE_COD;

const renderWith = (value: string | undefined, Page: any) => {
  if (value === undefined) delete process.env.ENABLE_COD;
  else process.env.ENABLE_COD = value;
  try {
    return renderToStaticMarkup(React.createElement(Page));
  } finally {
    if (original === undefined) delete process.env.ENABLE_COD;
    else process.env.ENABLE_COD = original;
  }
};

describe("the deploy's cash switch reaches the route", () => {
  const pages: Array<[string, any]> = [
    ["cart", CartPage],
    ["checkout", CheckoutPage],
    ["policy", PolicyPage],
  ];

  it.each(pages)("hands %s the flag off when ENABLE_COD=false", (name, Page) => {
    expect(renderWith("false", Page)).toContain(`${name}:false`);
  });

  it.each(pages)("hands %s the flag on for any other value, including unset", (name, Page) => {
    // The order service refuses cash only on the exact string "false", so an unset value is cash on
    // and a screen that read it the other way would hide a method checkout takes.
    expect(renderWith(undefined, Page)).toContain(`${name}:true`);
    expect(renderWith("true", Page)).toContain(`${name}:true`);
  });

  it("gates the checkout page's cash block on the flag, not only the prop it is handed", () => {
    // The wiring above proves the prop arrives. This pins the other half the row names: that the
    // checkout page's own cash button is behind it, so a deploy with cash off renders no button to
    // press. A source assertion rather than a render, and labelled as one: CheckoutClient needs a
    // session id, a cart and three network reads before it draws anything, so a render case here
    // would be a harness proving the harness. The assertion still reds on the change that matters -
    // drop `cashEnabled &&` from the condition and the cash block renders on every deploy.
    const source = fs.readFileSync(
      path.join(__dirname, "../../apps/user-ui/src/app/(routes)/checkout/CheckoutClient.tsx"),
      "utf8",
    );
    expect(source).toMatch(/\{!checkoutClosed && cashEnabled && \(/);
    // And the button it guards is the cash one, by its handler rather than by its label.
    const block = source.slice(source.indexOf("{!checkoutClosed && cashEnabled && ("));
    expect(block.slice(0, 1200)).toContain("placeCashOnDeliveryOrder");
  });

  it("is the route that reads the switch, not the body", () => {
    // A wrapper that passed a literal would satisfy neither half above, which is the point: the
    // value comes from process.env on every render, not from a default in the page.
    expect(renderWith("false", CartPage)).not.toContain("cart:true");
  });
});
