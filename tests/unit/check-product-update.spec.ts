// Product edits: each price is compared with what will be stored, not only with the other value in the request.
import { checkProductUpdate } from "../../apps/product-service/src/utils/check-product-update";

const existing = { regular_price: 100, sale_price: 80 };

it("accepts an edit that leaves prices consistent", () => {
  expect(checkProductUpdate({ regular_price: "120" }, existing)).toBeNull();
  expect(checkProductUpdate({ sale_price: "90" }, existing)).toBeNull();
  expect(checkProductUpdate({}, existing)).toBeNull();
});
it("refuses lowering the regular price below the stored sale price", () => {
  expect(checkProductUpdate({ regular_price: "50" }, existing)).toMatch(/sale_price/);
});
it("refuses raising the sale price above the stored regular price", () => {
  expect(checkProductUpdate({ sale_price: "150" }, existing)).toMatch(/sale_price/);
});
it("handles a product with no sale price", () => {
  expect(checkProductUpdate({ regular_price: "10" }, { regular_price: 100, sale_price: null })).toBeNull();
});
it("refuses bad titles, tags and stock", () => {
  expect(checkProductUpdate({ title: { a: 1 } }, existing)).toMatch(/title/);
  expect(checkProductUpdate({ tags: { a: 1 } }, existing)).toMatch(/tags/);
  expect(checkProductUpdate({ stock: "99999999" }, existing)).toMatch(/stock/);
});
