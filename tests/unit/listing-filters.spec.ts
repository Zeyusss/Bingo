// Listing filters: price matches the price a buyer pays, availability works.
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
  priceRangeFilter,
  stockFilterFromQuery,
} from "../../apps/product-service/src/controllers/product/shared";
import {
  getFilteredProducts,
  getTodaysDeals,
} from "../../apps/product-service/src/controllers/product/listings";
import { getTrendingProducts } from "../../apps/product-service/src/controllers/product/home";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

beforeEach(() => {
  (prisma as any).sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  (prisma as any).shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([]);
  db.products.count.mockResolvedValue(0);
  db.order_items.findMany.mockResolvedValue([]);
});

it("priceRangeFilter covers products with and without a sale price", () => {
  const f = priceRangeFilter(10, 100);
  expect(f.OR).toContainEqual({ sale_price: { gte: 10, lte: 100 } });
  // Optional chaining rather than a non-null assertion: the expected value is the object, so a
  // missing arm fails here instead of throwing - which is what the case is for. `noUncheckedIndexedAccess`
  // makes every index possibly undefined, and the arms this reads are indexes.
  expect(f.OR[1]?.AND?.[1]).toEqual({ regular_price: { gte: 10, lte: 100 } });
});

it("stockFilterFromQuery understands the UI labels and snake_case", () => {
  expect(stockFilterFromQuery("In Stock")).toEqual({ stock: { gt: 0 } });
  expect(stockFilterFromQuery(["out_of_stock"])).toEqual({ stock: { lte: 0 } });
  expect(stockFilterFromQuery("In Stock,Out of Stock")).toBeNull();
  expect(stockFilterFromQuery([{ a: 1 }, ""])).toBeNull();
  expect(stockFilterFromQuery(undefined)).toBeNull();
});

it("getFilteredProducts applies the price fallback and availability filter", async () => {
  await getFilteredProducts(
    { query: { status: "In Stock" } } as any,
    makeRes(),
    next,
  );
  const where = db.products.findMany.mock.calls[0][0].where;
  expect(where.OR).toBeDefined();
  expect(where.OR[1].AND[1].regular_price).toBeDefined();
  expect(where.stock).toEqual({ gt: 0 });
});

it("getTodaysDeals honours the UI availability labels", async () => {
  await getTodaysDeals(
    { query: { status: "Out of Stock" } } as any,
    makeRes(),
    next,
  );
  expect(db.products.findMany.mock.calls[0][0].where.stock).toEqual({
    lte: 0,
  });
});

it("getTrendingProducts maps availability to stock, not product status", async () => {
  await getTrendingProducts(
    { query: { status: "In Stock" } } as any,
    makeRes(),
    next,
  );
  const where = db.products.findMany.mock.calls[0][0].where;
  expect(where.status).toBe("Active");
  expect(where.stock).toEqual({ gt: 0 });
});

// The address's own availability parameter, which the search page has read since #2701 and this
// endpoint ignored: a link that said ?inStock=false narrowed the search page and did nothing here.
it("getFilteredProducts narrows to in stock on the address's inStock=true", async () => {
  await getFilteredProducts({ query: { inStock: "true" } } as any, makeRes(), next);
  expect(db.products.findMany.mock.calls[0][0].where.stock).toEqual({ gt: 0 });
});

it("getFilteredProducts leaves stock alone for inStock=false, the reading searchAdvanced has too", async () => {
  // A false value means out-of-stock items are included, and that is no constraint at all - the
  // search page's endpoint reads only "true" as well.
  await getFilteredProducts({ query: { inStock: "false" } } as any, makeRes(), next);
  expect(db.products.findMany.mock.calls[0][0].where.stock).toBeUndefined();
});

it("getFilteredProducts lets the sidebar's own status win over the page-level default", async () => {
  // Without this precedence, a page whose address says inStock=true could not reach its own
  // "Out of Stock" checkbox: the two name different stocks, and one of them would be dropped
  // without saying so.
  await getFilteredProducts(
    { query: { inStock: "true", status: "Out of Stock" } } as any,
    makeRes(),
    next,
  );
  expect(db.products.findMany.mock.calls[0][0].where.stock).toEqual({ lte: 0 });
});

it("getFilteredProducts lets a status naming in stock win over inStock=false", async () => {
  // The other direction of the same precedence. Without it the rule holds one way only: a buyer who
  // checks "In Stock" in the sidebar while the address carries the untick would get the untick's
  // answer, which is the option they just chose being ignored.
  await getFilteredProducts(
    { query: { inStock: "false", status: "In Stock" } } as any,
    makeRes(),
    next,
  );
  expect(db.products.findMany.mock.calls[0][0].where.stock).toEqual({ gt: 0 });
});
