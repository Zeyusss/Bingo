// Cart quantities are whole numbers; strings never get glued onto the old quantity.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
import { parseQuantity } from "../../apps/product-service/src/controllers/cart";

it("accepts whole numbers and numeric strings", () => {
  expect(parseQuantity(2)).toBe(2);
  expect(parseQuantity("3")).toBe(3);
  expect(parseQuantity(0)).toBe(0);
  expect(parseQuantity(-1)).toBe(-1);
});
it("refuses everything else", () => {
  for (const v of ["abc", "", " ", 1.5, null, undefined, {}, [1], NaN, Infinity, 100000]) {
    expect(parseQuantity(v as any)).toBeNull();
  }
});
