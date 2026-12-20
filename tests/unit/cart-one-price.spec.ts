// Rows 23 and 24 of the audit.
//
// 23: the cart showed `price || sale_price || regular_price` on each row but
// summed `sale_price` only, and the side cart and the checkout summary each
// summed a third thing. When a line's numbers differed, the total at the bottom
// was not the sum of the rows above it. One helper now decides a line's unit
// price for all three.
//
// 24: a coupon was checked once and then stayed applied after the cart changed,
// so the total kept subtracting a discount the checkout would not give.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  cartLineTotal,
  cartSubtotal,
  cartUnitPrice,
} from "../../apps/user-ui/src/utils/cart-price";
import {
  cartSignature,
  couponRemovedMessage,
  couponTransition,
  couponUncheckedMessage,
  reverifyCoupon,
  reverifyCouponForCart,
} from "../../apps/user-ui/src/utils/cart-coupon";
import OrderSummary from "../../apps/user-ui/src/shared/components/checkout/orderSummary";

describe("row 23: one unit price per line", () => {
  it("charges the sale price, capped at the regular price as the server caps it", () => {
    expect(cartUnitPrice({ sale_price: 200, regular_price: 250, price: 200 })).toBe(200);
    // A sale price is a discount, never a surcharge (resolve-cart-pricing.ts).
    expect(cartUnitPrice({ sale_price: 300, regular_price: 250, price: 300 })).toBe(250);
  });

  it("falls back to the price stored on the line, then to the regular price", () => {
    expect(cartUnitPrice({ price: 90, regular_price: 120 })).toBe(90);
    expect(cartUnitPrice({ regular_price: 120 })).toBe(120);
    // A line written before sale prices were backfilled is not free.
    expect(cartUnitPrice({ sale_price: 0, price: 90, regular_price: 120 })).toBe(90);
    expect(cartUnitPrice({})).toBe(0);
  });

  it("reads amounts stored as strings, and never returns NaN", () => {
    expect(cartUnitPrice({ sale_price: "1,234.50" })).toBe(1234.5);
    expect(cartUnitPrice({ sale_price: "n/a", price: "80" })).toBe(80);
    expect(Number.isNaN(cartUnitPrice({ sale_price: "abc" }))).toBe(false);
  });

  it("adds up to the rows it shows, even when a line's prices differ", () => {
    const cart = [
      { id: "p1", quantity: 2, price: 250, sale_price: 200, regular_price: 250 },
      { id: "p2", quantity: 1, price: 90, regular_price: 120 },
      { id: "p3", quantity: 3, sale_price: "40", regular_price: 50 },
    ];
    const rows = cart.map((item) => cartLineTotal(item));

    expect(rows).toEqual([400, 90, 120]);
    expect(cartSubtotal(cart)).toBe(rows.reduce((sum, row) => sum + row, 0));
  });

  it("counts whole quantities only, and an empty or missing cart is zero", () => {
    expect(cartLineTotal({ sale_price: 10, quantity: "3" })).toBe(30);
    expect(cartLineTotal({ sale_price: 10, quantity: -2 })).toBe(0);
    expect(cartLineTotal({ sale_price: 10 })).toBe(10);
    expect(cartSubtotal([])).toBe(0);
    expect(cartSubtotal(undefined)).toBe(0);
  });

  it("makes the checkout summary's own lines add up to its own subtotal", () => {
    const cartItems = [
      { id: "p1", title: "A", quantity: 2, price: 250, sale_price: 200, regular_price: 250 },
      // A sale price above the regular price: the server charges the regular
      // price, so the summary must show it too. `sale_price ?? price` showed 300.
      { id: "p2", title: "B", quantity: 1, price: 300, sale_price: 300, regular_price: 250 },
    ];
    // No server total, so the summary falls back to its own sum.
    const html = renderToStaticMarkup(
      React.createElement(OrderSummary, { cartItems, coupon: null, totalAmount: null })
    );
    const amounts = [...html.matchAll(/([\d,]+(?:\.\d+)?) EGP/g)].map((m) =>
      parseFloat(m[1].replace(/,/g, ""))
    );

    // Two line amounts and the total, and the total is their sum.
    expect(amounts).toEqual([400, 250, 650]);
  });
});

describe("row 24: a coupon is re-checked when the cart changes", () => {
  const cart = [
    { id: "p1", variantKey: "", quantity: 1, sale_price: 400 },
    { id: "p2", variantKey: "", quantity: 2, sale_price: 100 },
  ];

  it("changes the signature when a line is added, removed or re-counted", () => {
    const before = cartSignature(cart);
    expect(cartSignature(cart)).toBe(before);
    // A field that does not change what the coupon is worth leaves it alone.
    expect(cartSignature(cart.map((item) => ({ ...item, title: "renamed" })))).toBe(before);

    expect(cartSignature([...cart, { id: "p3", variantKey: "", quantity: 1 }])).not.toBe(before);
    expect(cartSignature([cart[0]])).not.toBe(before);
    expect(
      cartSignature([cart[0], { ...cart[1], quantity: 3 }])
    ).not.toBe(before);
    expect(cartSignature([])).toBe("");
  });

  it("keeps the coupon and takes the new amount when it still applies", async () => {
    const verify = jest.fn().mockResolvedValue({
      valid: true,
      discount: 10,
      discountAmount: "50.00",
      discountedProductId: "p1",
    });

    const result = await reverifyCoupon("SAVE10", cart, verify);

    expect(verify).toHaveBeenCalledWith("SAVE10", cart);
    expect(result.coupon).toEqual({
      code: "SAVE10",
      discountAmount: 50,
      discountPercent: 10,
      discountProductId: "p1",
    });
    expect(result.message).toBe("");
    expect(result.signature).toBe(cartSignature(cart));
  });

  it("clears it with the server's own reason when it no longer applies", async () => {
    const verify = jest.fn().mockResolvedValue({
      valid: false,
      discount: 0,
      discountAmount: 0,
      message: "This coupon has expired.",
    });

    const result = await reverifyCoupon("SAVE10", cart, verify);

    expect(result.coupon).toBeNull();
    expect(result.message).toBe('Coupon "SAVE10" was removed: This coupon has expired.');
  });

  it("clears it when the cart is emptied, without asking the server", async () => {
    const verify = jest.fn();

    const result = await reverifyCoupon("SAVE10", [], verify);

    expect(verify).not.toHaveBeenCalled();
    expect(result.coupon).toBeNull();
    expect(result.message).toBe('Coupon "SAVE10" no longer applies to your cart, so it was removed.');
  });

  it("asks to retry, and says nothing, when the check got no answer", async () => {
    const verify = jest.fn().mockRejectedValue(new Error("network"));

    const result = await reverifyCoupon("SAVE10", cart, verify);

    expect(result.retry).toBe(true);
    // Nothing is removed and nothing is said: no answer is not a verdict.
    expect(result.message).toBe("");
    expect(result.message).not.toBe(couponRemovedMessage("SAVE10"));
  });

  it("keeps the coupon on screen when the check is rate limited", async () => {
    // The verify-coupon limiter answers 429 after a burst of cart edits. The
    // buyer's discount must survive it: the page keeps what is on screen and
    // checks again.
    const rateLimited = Object.assign(new Error("Request failed with status code 429"), {
      response: { status: 429 },
    });
    const verify = jest.fn().mockRejectedValue(rateLimited);
    const onScreen = {
      code: "SAVE10",
      discountAmount: 40,
      discountPercent: 10,
      discountProductId: "p1",
    };

    const check = await reverifyCoupon("SAVE10", cart, verify);
    const transition = couponTransition(onScreen, check);

    expect(check.retry).toBe(true);
    expect(transition.retry).toBe(true);
    // The coupon that is on screen is exactly what stays on screen.
    expect(transition.coupon).toEqual(onScreen);
    expect(transition.message).toBe("");
    expect(transition.signature).toBeNull();
  });

  it("says nothing at all when no coupon was applied", async () => {
    const verify = jest.fn();

    const result = await reverifyCoupon("", cart, verify);

    expect(verify).not.toHaveBeenCalled();
    expect(result.coupon).toBeNull();
    expect(result.message).toBe("");
  });
});

describe("row 24: an answer that arrives for a cart the buyer has left", () => {
  it("changes nothing when the cart went to another shape and came back", async () => {
    const cartA = [{ id: "p1", variantKey: "", quantity: 1, sale_price: 400 }];
    const cartB = [{ id: "p1", variantKey: "", quantity: 2, sale_price: 400 }];

    // The coupon was checked against A, and applied.
    const applied = await reverifyCouponForCart({
      code: "SAVE10",
      cart: cartA,
      verify: jest.fn().mockResolvedValue({
        valid: true,
        discount: 10,
        discountAmount: "40.00",
        discountedProductId: "p1",
      }),
      currentSignature: () => cartSignature(cartA),
      isLatest: () => true,
    });
    expect(applied?.coupon?.discountAmount).toBe(40);

    // The buyer adds a unit, a check for B starts, and before it answers they
    // take the unit back out. Returning to A starts no new check, because A is
    // the cart the coupon was already checked against.
    let onScreen = cartSignature(cartB);
    let release: (value: any) => void = () => {};
    const answer = new Promise((resolve) => {
      release = resolve;
    });
    const pending = reverifyCouponForCart({
      code: "SAVE10",
      cart: cartB,
      verify: () => answer,
      currentSignature: () => onScreen,
      isLatest: () => true,
    });
    onScreen = cartSignature(cartA);
    release({ valid: false, message: "This coupon has expired." });

    // B's answer must not reach the page: the coupon still applies to A.
    expect(await pending).toBeNull();
  });

  it("still drops an answer that a newer check has replaced", async () => {
    const cart = [{ id: "p1", variantKey: "", quantity: 1, sale_price: 400 }];
    let latest = true;

    const pending = reverifyCouponForCart({
      code: "SAVE10",
      cart,
      verify: jest.fn().mockResolvedValue({ valid: true, discount: 5, discountAmount: "20.00" }),
      currentSignature: () => cartSignature(cart),
      isLatest: () => latest,
    });
    latest = false;

    expect(await pending).toBeNull();
  });
});

// The three-failure sentence is a notice, not an error: the coupon is still
// applied and nothing the buyer did was lost. It must not sit in the red box
// that says a request failed, and the background check must not fire the shared
// "this was not sent" toast while the buyer has sent nothing.
describe("row 24: a quiet re-check, and a notice instead of an error", () => {
  const page = require("fs").readFileSync(
    require("path").join(__dirname, "../../apps/user-ui/src/app/(routes)/cart/CartClient.tsx"),
    "utf8",
  );

  it("sends the re-check with the quiet flag, so a refusal shows no toast", () => {
    expect(page).toMatch(/verify-coupon[\s\S]{0,300}quiet: true/);
  });

  it("puts the three-failure sentence in a notice, not the error box", () => {
    expect(page).toContain("setCouponNotice(couponUncheckedMessage(storedCouponCode))");
    expect(page).not.toContain("setError(couponUncheckedMessage(storedCouponCode))");
    // Amber, next to the red box rather than inside it.
    expect(page).toMatch(/couponNotice && \([\s\S]{0,200}bg-amber-50/);
  });

  it("clears the notice once the server gives a real answer", () => {
    expect(page).toMatch(/count: 0 \};\s*setCouponNotice\(""\)/);
  });
});

describe("row 24: a fresh coupon clears the old notice", () => {
  const page = () =>
    require("fs").readFileSync(
      require("path").join(__dirname, "../../apps/user-ui/src/app/(routes)/cart/CartClient.tsx"),
      "utf8",
    );

  it("clears the re-check notice on every apply attempt, beside the error", () => {
    // A rejected code leaves no discount in the totals, so the old "we could not
    // re-check it, it is still applied" notice must not survive the attempt and
    // sit next to the rejection. Both are cleared at the top of the handler.
    expect(page()).toMatch(
      /const couponCodeApplyHandler = async \(\) => \{\s*setError\(""\);\s*(?:\/\/[^\n]*\n\s*)*setCouponNotice\(""\);/,
    );
  });

});
