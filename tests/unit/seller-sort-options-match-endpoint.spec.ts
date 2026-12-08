// Sort options that exist and do nothing.
//
// Row 1036. FilterControls hardcoded six sort options for every list page
// (Date Created, Last Updated, Name, Total, Stock, Price) while each endpoint
// accepts a different set. The orders handler falls back to createdAt for
// anything outside ["createdAt","total","status","deliveryStatus"], payments for
// anything outside ["total","status","deliveryStatus"], the products handler for
// anything outside its field mapping, and the events handler for anything
// outside its own list. Rendered, both the Orders and Payments toolbars offered
// Stock and Price, and choosing either changed nothing.
//
// There are four consumers, not two: payments:253, orders:206, all-products:369
// and all-events:319, each passing sortBy straight through.
//
// Each page now passes its own list, and this spec pins each list to the
// endpoint behind it in both directions: every value a page offers is accepted
// by that page's handler, and the handler still contains the allowlist this
// spec reads.
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

const valuesOf = (source: string, name: string): string[] => {
  const block = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\]`).exec(source);
  expect(block).not.toBeNull();
  return [...block![1].matchAll(/value:\s*"([^"]+)"/g)].map((m) => m[1]);
};

const CONTROLS = "apps/seller-ui/src/shared/components/filters/FilterControls.tsx";
const ORDERS = "apps/seller-ui/src/app/(routes)/dashboard/orders/page.tsx";
const PAYMENTS = "apps/seller-ui/src/app/(routes)/dashboard/payments/page.tsx";
const PRODUCTS = "apps/seller-ui/src/app/(routes)/dashboard/all-products/page.tsx";
const EVENTS = "apps/seller-ui/src/app/(routes)/dashboard/all-events/page.tsx";

describe("each list page offers only the sorts its endpoint honours", () => {
  it("no longer hardcodes one option list for every page", () => {
    const controls = read(CONTROLS);
    expect(controls).not.toMatch(/<option value="sale_price">/);
    expect(controls).not.toMatch(/<option value="stock">/);
    expect(controls).toMatch(/sortOptions/);
  });

  it("orders offers what the orders handler accepts", () => {
    const accepted = ["createdAt", "total", "status", "deliveryStatus"];
    expect(read("apps/order-service/src/controllers/order/orders.ts")).toMatch(
      /validSortBy = \["createdAt", "total", "status", "deliveryStatus"\]/,
    );
    for (const value of valuesOf(read(ORDERS), "ORDER_SORT_OPTIONS")) {
      expect(accepted).toContain(value);
    }
  });

  it("payments offers what the payments handler accepts", () => {
    // The handler's own list, read exactly; createdAt is NOT on it and reaches the query through the
    // else branch, so it is listed separately as the fallback rather than smuggled into the accepted
    // set - an entry there that the code only reaches by falling through is a claim the code does not
    // make.
    const source = read("apps/order-service/src/controllers/order/seller-payments.ts");
    const list = /if \(\[([^\]]*)\]\.includes\(sortBy\)\)/.exec(source);
    expect(list).not.toBeNull();
    const accepted = [...list![1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    // The else branch is where createdAt is honoured, and it is the only place: asserting that keeps
    // the fallback explicit instead of listing a value the handler never matches.
    const fallback = /else \{\s*orderBy\.createdAt = sortOrder;/.exec(source);
    expect(fallback).not.toBeNull();
    for (const value of valuesOf(read(PAYMENTS), "PAYMENT_SORT_OPTIONS")) {
      expect(accepted.includes(value) || value === "createdAt").toBe(true);
    }
  });

  it("products offers what the products handler accepts", () => {
    // The handler's allowlist is the mapping's own keys, so this reads them rather than checking that
    // the identifier exists: an earlier version of this case compared the page against a copy of the
    // list held here, and dropping `stock: "stock",` from the mapping left it green while the page
    // kept offering Stock and the handler fell back to createdAt. A key removed from the mapping is
    // a sort the handler stops honouring, so the page's list has to move with it.
    const source = read("apps/product-service/src/controllers/product/products.ts");
    const block = /const sortFieldMapping[\s\S]*?\n\s{4}\};/.exec(source);
    expect(block).not.toBeNull();
    const accepted = [...block![0].matchAll(/^\s{6}(\w+):/gm)].map((match) => match[1]);
    // The fallback the handler applies to anything it does not know, so a page may offer it too.
    expect(source).toMatch(/sortFieldMapping\[sortBy as string\] \|\| "createdAt"/);
    expect(accepted.length).toBeGreaterThan(5);
    for (const value of valuesOf(read(PRODUCTS), "PRODUCT_SORT_OPTIONS")) {
      expect(accepted).toContain(value);
    }
  });

  it("events offers what the events handler accepts", () => {
    // The events table prints sale_price || regular_price, and the handler can
    // only order by one stored field, so no price sort is offered here either:
    // rows that print the regular price would be ordered by a sale price they
    // do not have.
    const accepted = ["title", "regular_price", "sale_price", "stock", "starting_date", "ending_date", "createdAt"];
    expect(read("apps/seller-service/src/controllers/seller/events.ts")).toMatch(
      /validSortFields = \['title', 'regular_price', 'sale_price', 'stock', 'starting_date', 'ending_date', 'createdAt'\]/,
    );
    for (const value of valuesOf(read(EVENTS), "EVENT_SORT_OPTIONS")) {
      expect(accepted).toContain(value);
    }
  });
});
