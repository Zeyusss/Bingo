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

import { quantityProblem } from "../../apps/product-service/src/controllers/cart";

describe("quantityProblem", () => {
  it("is null for a good quantity", () => {
    expect(quantityProblem(1)).toBeNull();
    expect(quantityProblem("7")).toBeNull();
    expect(quantityProblem(1000)).toBeNull();
  });
  it("says a quantity above the cap is too large, not that it is not a whole number", () => {
    expect(quantityProblem(1001)).toBe("Quantity cannot be more than 1000");
    expect(quantityProblem("5000")).toBe("Quantity cannot be more than 1000");
    expect(quantityProblem(-5000)).toBe("Quantity cannot be more than 1000");
  });
  it("says so when it is not a whole number", () => {
    for (const v of ["abc", 1.5, null, NaN, {}]) {
      expect(quantityProblem(v)).toBe("Quantity must be a whole number of 1 or more");
    }
  });
  it("tells the caller to remove the item instead of sending 0 or a negative", () => {
    expect(quantityProblem(0)).toMatch(/1 or more/);
    expect(quantityProblem(-3)).toMatch(/remove/);
  });
});
