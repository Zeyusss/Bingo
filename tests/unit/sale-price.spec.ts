// A product must always have a price a buyer can be charged. `sale_price` used
// to be nullable, so a product with no discount had no value there: price sorts
// ranked it as free and the price filter had to look at two fields.
import { resolveSalePrice, salePriceIsCleared, salePriceIsMissing } from "../../apps/product-service/src/utils/sale-price";
import { checkProductUpdate } from "../../apps/product-service/src/utils/check-product-update";

describe("resolveSalePrice", () => {
  it("stores the price the seller typed", () => {
    expect(resolveSalePrice({ salePrice: "199.5", regularPrice: 250 })).toBe(199.5);
    expect(resolveSalePrice({ salePrice: 120, regularPrice: 250 })).toBe(120);
  });

  it("falls back to the regular price when there is no discount", () => {
    expect(resolveSalePrice({ regularPrice: 250 })).toBe(250);
    expect(resolveSalePrice({ regularPrice: "250", salePrice: "" })).toBe(250);
    expect(resolveSalePrice({ regularPrice: 250, salePrice: null })).toBe(250);
  });

  it("keeps a discount that is already stored when the request leaves it out", () => {
    expect(
      resolveSalePrice({ regularPrice: 300, existingSalePrice: 200 }),
    ).toBe(200);
  });

  it("prefers a new sale price over the stored one", () => {
    expect(
      resolveSalePrice({ salePrice: "150", regularPrice: 300, existingSalePrice: 200 }),
    ).toBe(150);
  });

  it("follows a lowered regular price instead of the stale stored one", () => {
    // 100/100, seller cuts the regular price to 80 and leaves sale_price out.
    expect(
      resolveSalePrice({ regularPrice: 80, existingSalePrice: 100 }),
    ).toBe(80);
  });

  it("keeps a real discount that is still below the regular price", () => {
    expect(
      resolveSalePrice({ regularPrice: 90, existingSalePrice: 80 }),
    ).toBe(80);
  });

  it("never stores a sale price above the regular price", () => {
    expect(
      resolveSalePrice({ salePrice: 120, regularPrice: 100 }),
    ).toBe(100);
  });

  it("ignores values that are not a usable price", () => {
    expect(resolveSalePrice({ salePrice: "abc", regularPrice: 90 })).toBe(90);
    expect(resolveSalePrice({ salePrice: -5, regularPrice: 90 })).toBe(90);
    expect(resolveSalePrice({})).toBeNull();
  });
});

describe("an emptied sale price ends the sale (row 928)", () => {
  it("stores the regular price when the seller empties a field that held a discount", () => {
    // The page sends "" for a cleared field. Before row 928 that was refused with a
    // 400 at the controller, and the resolver underneath it would have kept the
    // stored discount anyway - so clearing the field could not end a sale.
    expect(resolveSalePrice({ salePrice: "", regularPrice: 300, existingSalePrice: 200 })).toBe(300);
    expect(resolveSalePrice({ salePrice: null, regularPrice: 300, existingSalePrice: 200 })).toBe(300);
    expect(resolveSalePrice({ salePrice: "   ", regularPrice: 300, existingSalePrice: 200 })).toBe(300);
  });

  it("tells an emptied field apart from one the request left out", () => {
    // Silence is not a clear: an edit that does not mention the sale price must
    // not end the sale.
    expect(resolveSalePrice({ regularPrice: 300, existingSalePrice: 200 })).toBe(200);
  });

  it("follows a regular price lowered in the same save that clears the field", () => {
    expect(resolveSalePrice({ salePrice: "", regularPrice: 150, existingSalePrice: 200 })).toBe(150);
  });

  it("is not a clear when the value is merely not a price", () => {
    // "abc" is a mistake, not a clear, so the resolver is not what refuses it - the
    // controller is, with a message that says how to clear.
    expect(salePriceIsCleared("abc")).toBe(false);
    expect(salePriceIsCleared(undefined)).toBe(false);
    expect(salePriceIsCleared(0)).toBe(false);
    expect(salePriceIsCleared("")).toBe(true);
  });
});

describe("salePriceIsMissing", () => {
  it("recognises the rows the backfill has to touch", () => {
    expect(salePriceIsMissing(null)).toBe(true);
    expect(salePriceIsMissing(undefined)).toBe(true);
    expect(salePriceIsMissing(0)).toBe(false);
    expect(salePriceIsMissing(120)).toBe(false);
  });
});

describe("checkProductUpdate with the new invariant", () => {
  it("lets a seller lower the regular price when the product has no discount", () => {
    // sale_price equals regular_price on a product with no discount.
    expect(
      checkProductUpdate({ regular_price: "200" }, { regular_price: 250, sale_price: 250 }),
    ).toBeNull();
  });

  it("still refuses to go below a real discount", () => {
    expect(
      checkProductUpdate({ regular_price: "180" }, { regular_price: 250, sale_price: 200 }),
    ).toBe("sale_price cannot exceed regular_price");
  });

  it("lets a seller clear the sale price and lower the regular price in one save", () => {
    // Clearing means the price to pay becomes the regular one, so there is nothing
    // left to compare with the old discount - reading the empty field as "keep the
    // stored 200" would refuse the edit as above.
    expect(
      checkProductUpdate({ sale_price: "", regular_price: "150" }, { regular_price: 250, sale_price: 200 }),
    ).toBeNull();
  });
});
