// Wishlist only holds products that can still be bought.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
import { isListedProduct } from "../../apps/product-service/src/controllers/wishlist";

it("accepts an active product (isDeleted false or unset)", () => {
  expect(isListedProduct({ status: "Active", isDeleted: false })).toBe(true);
  expect(isListedProduct({ status: "Active", isDeleted: null })).toBe(true);
});
it("refuses deleted, inactive and missing products", () => {
  expect(isListedProduct({ status: "Active", isDeleted: true })).toBe(false);
  expect(isListedProduct({ status: "Draft" })).toBe(false);
  expect(isListedProduct(null)).toBe(false);
});
