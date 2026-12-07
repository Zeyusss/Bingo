// A price is money in a piaster currency: more than two decimals cannot be paid.
// sale_price is a Float and was only checked > 0, so 30.125 was storable. Two shops
// at 30.125 each: the session total is 60.25 and the intent charges 6025 minor; each
// order row stores 30.125 and reads back as 3013, so the rows record 6026. One
// piaster recorded that was never charged, and nothing at placement catches it.
// The price is refused where it is written.
import { createProductSchema } from "../../apps/product-service/src/schemas/product.schemas";
import { checkProductUpdate } from "../../apps/product-service/src/utils/check-product-update";

const validBody = (overrides: Record<string, unknown> = {}) => ({
  title: "Mug",
  short_description: "A mug",
  detailed_description: "A ceramic mug",
  slug: "mug",
  tags: "kitchen",
  category: "home",
  subCategory: "kitchen",
  stock: 5,
  regular_price: 40,
  images: [{ fileId: "f1", file_url: "https://example.test/a.png" }],
  ...overrides,
});

const issuePaths = (body: unknown) => {
  const parsed = createProductSchema.safeParse(body);
  return parsed.success ? [] : parsed.error.issues.map((i) => i.path.join("."));
};

describe("creating a product", () => {
  it("accepts prices with at most two decimals, including ones that are not exact in binary", () => {
    expect(issuePaths(validBody({ regular_price: 40, sale_price: 30.12 }))).toEqual([]);
    expect(issuePaths(validBody({ regular_price: 40, sale_price: 9.95 }))).toEqual([]);
    expect(issuePaths(validBody({ regular_price: "40.10", sale_price: "30.1" }))).toEqual([]);
  });

  it("refuses a sale price with more than two decimals", () => {
    expect(issuePaths(validBody({ sale_price: 30.125 }))).toEqual(["sale_price"]);
    expect(issuePaths(validBody({ sale_price: "30.005" }))).toEqual(["sale_price"]);
    expect(issuePaths(validBody({ sale_price: 0.004 }))).toEqual(["sale_price"]);
  });

  it("refuses a regular price with more than two decimals", () => {
    expect(issuePaths(validBody({ regular_price: 30.125 }))).toEqual(["regular_price"]);
  });
});

describe("editing a product", () => {
  const existing = { regular_price: 100, sale_price: 80 };

  it("accepts a two-decimal price and refuses a longer one on either field", () => {
    expect(checkProductUpdate({ sale_price: "30.12" }, existing)).toBeNull();
    expect(checkProductUpdate({ sale_price: "30.125" }, existing)).toMatch(/sale_price.*2 decimal/);
    expect(checkProductUpdate({ regular_price: "120.005" }, existing)).toMatch(/regular_price.*2 decimal/);
  });
});
