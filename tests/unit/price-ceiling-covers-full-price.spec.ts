// The default listing is sent as `priceRange=0,<ceiling>`, so the ceiling route
// decides what that listing can show. It aggregated `_max` over `sale_price`
// alone, which is the highest DISCOUNTED price in the catalogue: a product
// priced above it with no sale price of its own fell outside the range and
// never appeared. Measured on the live stack on a nine-product catalogue where
// the most expensive product had no sale price - `/product/api/price-ceiling`
// answered 1550 against a 3200 regular price, `get-filtered-products` with
// `priceRange=0,1550` returned 7, the same call with `0,3200` returned 8, and
// the page printed "Showing 1-7 of 7".
//
// So the assertion that carries the behaviour is the listing's contents, not
// the number: a ceiling that is merely bigger would pass a number assertion and
// still hide the product if the range never reached the filter. Each case below
// drives the two real handlers over one catalogue - the ceiling route, then the
// filtered listing with the range the pages build from its answer.
//
// The double is not a canned answer: `aggregate`, `findMany` and `count` read
// the clause the handler builds and evaluate it against the catalogue, so the
// price predicate is the production one (`priceRangeFilter`) and a ceiling that
// under-covers fails here. What it cannot answer is Mongo's own reading of
// `{ isSet: false }` against an absent field; the live stack answers that.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { aggregate: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getPriceCeiling } from "../../apps/product-service/src/controllers/product/search";
import { getFilteredProducts } from "../../apps/product-service/src/controllers/product/listings";

type Product = {
  id: string;
  title: string;
  status: string;
  shopId: string;
  isDeleted: boolean;
  stock: number;
  sale_price: number | null;
  regular_price: number;
  createdAt: Date;
};

const product = (id: string, sale: number | null, regular: number): Product => ({
  id,
  title: `product ${id}`,
  status: "Active",
  shopId: "shop-1",
  isDeleted: false,
  stock: 5,
  sale_price: sale,
  regular_price: regular,
  createdAt: new Date("2026-12-01T00:00:00Z"),
});

// The clause shapes the handlers produce: priceRangeFilter's two arms, the
// visibility filter, unset("sale_price") and the not-deleted pair.
const matches = (clause: any, row: any): boolean => {
  if (clause === undefined || clause === null) return true;
  return Object.entries(clause).every(([key, condition]: [string, any]) => {
    if (key === "AND") return (condition as any[]).every((c) => matches(c, row));
    if (key === "OR") return (condition as any[]).some((c) => matches(c, row));
    const actual = row[key];
    if (condition === null) return actual === null || actual === undefined;
    if (typeof condition !== "object") return actual === condition;
    if (condition.isSet === false) return actual === null || actual === undefined;
    if (condition.in) return (condition.in as any[]).includes(actual);
    if (condition.not !== undefined) return actual !== condition.not;
    if (condition.gte !== undefined && !(actual >= condition.gte)) return false;
    if (condition.lte !== undefined && !(actual <= condition.lte)) return false;
    if (condition.gt !== undefined && !(actual > condition.gt)) return false;
    return true;
  });
};

const db = prisma as any;

const loadCatalogue = (catalogue: Product[]) => {
  db.products.aggregate.mockImplementation(async ({ where, _max }: any) => {
    const fields = Object.keys(_max);
    const out: Record<string, number | null> = {};
    for (const field of fields) {
      const values = catalogue
        .filter((row) => matches(where, row))
        .map((row: any) => row[field])
        .filter((v) => typeof v === "number") as number[];
      out[field] = values.length ? Math.max(...values) : null;
    }
    return { _max: out };
  });
  db.products.findMany.mockImplementation(async ({ where, skip = 0, take = 12 }: any) =>
    catalogue.filter((row) => matches(where, row)).slice(skip, skip + take),
  );
  db.products.count.mockImplementation(async ({ where }: any) =>
    catalogue.filter((row) => matches(where, row)).length,
  );
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ceilingOf = async (): Promise<number> => {
  const res = makeRes();
  await getPriceCeiling({} as any, res, jest.fn());
  return res.json.mock.calls[0][0].max;
};

const defaultListing = async (ceiling: number) => {
  const res = makeRes();
  await getFilteredProducts({ query: { priceRange: `0,${ceiling}`, page: "1", limit: "12" } } as any, res, jest.fn());
  return res.json.mock.calls[0][0].products as Product[];
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  db.shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
});

describe("the price ceiling the default listing is built from", () => {
  it("covers a full-price product priced above every sale price, and the listing shows it", async () => {
    const expensive = product("3200", null, 3200);
    const catalogue = [product("sale-1550", 1550, 2000), product("cheap", 400, 900), expensive];
    loadCatalogue(catalogue);

    const ceiling = await ceilingOf();
    expect(ceiling).toBe(3200);

    const listed = await defaultListing(ceiling);
    expect(listed.map((row) => row.id)).toContain(expensive.id);
    expect(listed).toHaveLength(catalogue.length);
  });

  it("covers a product whose sale price is above its own regular price", async () => {
    const mispriced = product("sale-above-own", 1700, 1500);
    const catalogue = [product("full-price-1200", null, 1200), mispriced];
    loadCatalogue(catalogue);

    const ceiling = await ceilingOf();
    expect(ceiling).toBe(1700);

    const listed = await defaultListing(ceiling);
    expect(listed.map((row) => row.id)).toContain(mispriced.id);
    expect(listed).toHaveLength(catalogue.length);
  });

  it("does not read a discounted product's crossed-out price as a price anyone pays", async () => {
    // regular 9000 with a 500 sale is a product a buyer can buy for 500; the
    // ceiling is the highest price actually charged, so it stays at 700.
    const catalogue = [product("big-discount", 500, 9000), product("plain", null, 700)];
    loadCatalogue(catalogue);

    expect(await ceilingOf()).toBe(700);
  });

  it("answers zero when nothing is listed, so the client keeps its own default", async () => {
    loadCatalogue([]);
    expect(await ceilingOf()).toBe(0);
  });
});
