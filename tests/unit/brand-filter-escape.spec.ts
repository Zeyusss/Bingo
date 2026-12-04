// Mongo `contains` is an unescaped regex: brand=.* matched every product.
import { readFileSync } from "fs";
import { escapeRegex } from "../../packages/libs/validation/escape-regex";

const read = (p: string) => readFileSync(p, "utf8");

describe("brand filters escape user input", () => {
  it("escapeRegex neutralises a match-everything pattern", () => {
    expect(new RegExp(escapeRegex(".*")).test("Acme")).toBe(false);
    expect(new RegExp(escapeRegex("a+(b"), "i").test("A+(B Co")).toBe(true);
  });
  it("tripwire: search and seller listing pass brand through escapeRegex", () => {
    expect(read("apps/product-service/src/controllers/product/search.ts")).toMatch(
      /contains: escapeRegex\(brand\.trim\(\)/
    );
    expect(read("apps/product-service/src/controllers/product/products.ts")).toMatch(
      /brand: \{ contains: searchRx/
    );
  });
});
