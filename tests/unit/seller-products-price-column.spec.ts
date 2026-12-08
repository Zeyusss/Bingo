// A price column that prints nothing for a priced product.
//
// Row 1036. /dashboard/all-products renders the Price cell with
// formatEgp(row.original.sale_price), so a product with a regular price and no
// sale price shows a dash where every other row shows a number - rendered, the
// "Linen table runner" row was a dash against a 420.00 EGP regular price. The
// column was also keyed on "price", a different field from the one it printed -
// though no header sorts here at all (getCoreRowModel only, no sorting model), so
// the accessor was not the mechanism; the mis-sort below was.
//
// The server side is the third leg: the products handler maps "price" to
// regular_price (product-service controllers/product/products.ts sortFieldMapping)
// and has no "sale_price" key at all, so the option the toolbar sent fell back to
// createdAt - the Price sort was ignored on this page too, not just on Orders and
// Payments.
//
// The cell now prints the price a buyer pays, sale price when there is one and
// the regular price otherwise, and the toolbar offers no price sort, because the
// only field the endpoint can order by (regular_price) is not the number this
// column prints. Option value, accessor and server map are reconciled by removing
// the sort rather than by pointing it at a different number.
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");
const PAGE = "apps/seller-ui/src/app/(routes)/dashboard/all-products/page.tsx";

describe("the products table prints the price a buyer pays", () => {
  const page = read(PAGE);

  it("falls back to the regular price when there is no sale price", () => {
    expect(page).toMatch(/formatEgp\(\s*row\.original\.sale_price \?\? row\.original\.regular_price\s*\)/);
  });

  it("no longer prints a bare sale price", () => {
    expect(page).not.toMatch(/formatEgp\(row\.original\.sale_price\)/);
  });

  it("does not offer a price sort over a field the column does not print", () => {
    expect(page).not.toMatch(/value: "sale_price"/);
    expect(page).not.toMatch(/value: "price"/);
  });

  it("pins the server map the sort decision rests on", () => {
    const products = read("apps/product-service/src/controllers/product/products.ts");
    const map = /const sortFieldMapping[\s\S]*?\n\s{4}\};/.exec(products);
    expect(map).not.toBeNull();
    // price sorts by the regular price; sale_price is not a key and falls back.
    expect(map![0]).toMatch(/price: "regular_price"/);
    expect(map![0]).not.toMatch(/sale_price/);
    expect(products).toMatch(/sortFieldMapping\[sortBy as string\] \|\| "createdAt"/);
  });
});
