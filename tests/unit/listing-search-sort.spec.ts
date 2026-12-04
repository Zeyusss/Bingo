// Search, sort and category filtering on the listings. All three used to be
// decided in the browser over the twelve rows of the current page, and the
// category filter compared a slug against a stored display name.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn(), count: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  resolveCategoryValues,
  categorySlugFor,
  CATEGORY_OPTIONS,
} from "@packages/libs/validation/categories";
import {
  tokenizeSearch,
  buildSearchClause,
  buildProductSortOrder,
} from "../../apps/product-service/src/utils/product-query";
import {
  getFilteredProducts,
  getFilteredEvents,
} from "../../apps/product-service/src/controllers/product/listings";
import { searchAdvanced } from "../../apps/product-service/src/controllers/product/search";

const db = prisma as any;
const next = jest.fn();

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  (prisma as any).sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  (prisma as any).shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([]);
  db.products.count.mockResolvedValue(0);
});

describe("resolveCategoryValues", () => {
  it("maps the slug the filter UI sends to the name products store", () => {
    expect(resolveCategoryValues("clothing")).toEqual(["Clothing & Fashion"]);
    expect(resolveCategoryValues(["jewelry", "home_decor"])).toEqual([
      "Jewelry & Accessories",
      "Home Decor",
    ]);
  });

  it("takes a comma separated list and ignores blanks", () => {
    expect(resolveCategoryValues("clothing, ,art")).toEqual([
      "Clothing & Fashion",
      "Art & Collectibles",
    ]);
  });

  it("accepts the display name back, whatever the case or the ampersand", () => {
    expect(resolveCategoryValues("clothing & fashion")).toEqual(["Clothing & Fashion"]);
    expect(resolveCategoryValues("CLOTHING AND FASHION")).toEqual(["Clothing & Fashion"]);
  });

  it("passes a category the list does not know straight through", () => {
    expect(resolveCategoryValues("Bespoke Hats")).toEqual(["Bespoke Hats"]);
  });

  it("does not repeat a value that arrived twice", () => {
    expect(resolveCategoryValues(["clothing", "Clothing & Fashion"])).toEqual([
      "Clothing & Fashion",
    ]);
  });

  it("knows the slug for a stored category", () => {
    expect(categorySlugFor("Clothing & Fashion")).toBe("clothing");
    expect(categorySlugFor("Bespoke Hats")).toBeNull();
    expect(CATEGORY_OPTIONS.length).toBeGreaterThan(20);
  });
});

describe("tokenizeSearch", () => {
  it("splits a phrase into the words that must all match", () => {
    expect(tokenizeSearch("red shoes")).toEqual(["red", "shoes"]);
  });

  it("drops punctuation and repeats, and caps the work", () => {
    expect(tokenizeSearch("  Red, red   SHOES! ")).toEqual(["red", "shoes"]);
    expect(tokenizeSearch("a b c d e f g h i")).toHaveLength(6);
    expect(tokenizeSearch(undefined)).toEqual([]);
    expect(tokenizeSearch("")).toEqual([]);
  });
});

describe("buildSearchClause", () => {
  it("builds one clause per token, matching title, description, category or tag", () => {
    const clause = buildSearchClause(["red", "shoes"]);
    expect(clause).toHaveLength(2);
    expect(clause[0].OR).toHaveLength(4);
    expect(JSON.stringify(clause[0])).toContain("short_description");
    expect(JSON.stringify(clause[0])).toContain('"has":"red"');
  });
});

describe("buildProductSortOrder", () => {
  it("understands the names the listing pages send", () => {
    expect(buildProductSortOrder("price-low")).toEqual({ sale_price: "asc" });
    expect(buildProductSortOrder("price-high")).toEqual({ sale_price: "desc" });
    expect(buildProductSortOrder("price_low")).toEqual({ sale_price: "asc" });
    expect(buildProductSortOrder("average")).toEqual({ ratings: "desc" });
    expect(buildProductSortOrder("popular")).toEqual({ totalSales: "desc" });
  });

  it("always returns an order, so a page is never arbitrary", () => {
    expect(buildProductSortOrder(undefined)).toEqual({ createdAt: "desc" });
    expect(buildProductSortOrder("nonsense")).toEqual({ createdAt: "desc" });
  });
});

describe("getFilteredProducts", () => {
  it("sorts and searches in the query, not in the browser", async () => {
    const res = makeRes();
    await getFilteredProducts(
      {
        query: {
          sort: "price-low",
          search: "red shoes",
          categories: "clothing",
          page: "2",
          limit: "12",
        },
      } as any,
      res,
      next,
    );

    const args = db.products.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual({ sale_price: "asc" });
    expect(args.skip).toBe(12);
    expect(args.where.category).toEqual({ in: ["Clothing & Fashion"] });
    expect(args.where.AND).toHaveLength(3); // not-deleted + one clause per word
    // The count has to see the same filters, or the page count lies.
    expect(db.products.count.mock.calls[0][0].where).toEqual(args.where);
  });

  it("leaves the query alone when no search or category was sent", async () => {
    const res = makeRes();
    await getFilteredProducts({ query: {} } as any, res, next);
    const args = db.products.findMany.mock.calls[0][0];
    expect(args.where.AND).toEqual([{ OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }] }]);
    expect(args.where.category).toBeUndefined();
    expect(args.orderBy).toEqual({ createdAt: "desc" });
  });
});

describe("getFilteredEvents", () => {
  it("sorts and searches offers the same way", async () => {
    const res = makeRes();
    await getFilteredEvents(
      { query: { sort: "price-high", search: "vintage lamp", categories: "home_decor" } } as any,
      res,
      next,
    );
    const args = db.products.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual({ sale_price: "desc" });
    expect(args.where.category).toEqual({ in: ["Home Decor"] });
    expect(args.where.AND).toHaveLength(3); // not-deleted + one clause per word
  });
});

describe("searchAdvanced", () => {
  it("maps the category slug the modal sends to the stored name", async () => {
    const res = makeRes();
    await searchAdvanced(
      { query: { categories: "clothing", inStock: "false" } } as any,
      res,
      next,
    );
    const args = db.products.findMany.mock.calls[0][0];
    expect(args.where.category).toEqual({ in: ["Clothing & Fashion"] });
  });

  it("requires every word of a multi-word search, not the exact phrase", async () => {
    const res = makeRes();
    await searchAdvanced({ query: { query: "red shoes" } } as any, res, next);
    const args = db.products.findMany.mock.calls[0][0];
    const clauses = args.where.AND.filter((clause: any) => clause.OR && !JSON.stringify(clause).includes("isSet"));
    expect(clauses).toHaveLength(2);
    const flat = JSON.stringify(clauses);
    expect(flat).toContain('"contains":"red"');
    expect(flat).toContain('"contains":"shoes"');
  });
});
