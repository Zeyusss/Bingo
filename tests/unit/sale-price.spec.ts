// A product must always have a price a buyer can be charged. `sale_price` used
// to be nullable, so a product with no discount had no value there: price sorts
// ranked it as free and the price filter had to look at two fields.
import { resolveSalePrice, salePriceIsMissing } from "../../apps/product-service/src/utils/sale-price";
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
});
