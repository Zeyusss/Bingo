// Round 27 mediums: filters that were accepted and then dropped, and a sort
// dropdown the API only half understood.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn(), count: jest.fn() },
    shops: { findMany: jest.fn(), count: jest.fn() },
    // The listings narrow to products whose shop is public, which resolves the
    // visible shops first (sellers, then their shops).
    sellers: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { listFromQuery } from "../../apps/product-service/src/controllers/product/shared";
import {
  getFilteredProducts,
  getFilteredEvents,
  getTodaysDeals,
  getFilteredShops,
} from "../../apps/product-service/src/controllers/product/listings";
import {
  searchAdvanced,
  getSearchSuggestions,
} from "../../apps/product-service/src/controllers/product/search";

const db = prisma as any;
const next = jest.fn();
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.set = jest.fn().mockReturnValue(res);
  res.locals = {};
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([]);
  db.products.count.mockResolvedValue(0);
  db.shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
  db.shops.count.mockResolvedValue(0);
  db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
});

describe("listFromQuery", () => {
  it("splits the comma-joined string the filter UI sends", () => {
    expect(listFromQuery("M,L")).toEqual(["M", "L"]);
    expect(listFromQuery(["S", "M,L"])).toEqual(["S", "M", "L"]);
  });

  it("trims, drops blanks and repeats", () => {
    expect(listFromQuery(" M , ,M, L ")).toEqual(["M", "L"]);
    expect(listFromQuery(undefined)).toEqual([]);
    expect(listFromQuery([1, "M"])).toEqual(["M"]);
  });
});

describe("size and colour filters", () => {
  it("two sizes return the two sizes, not a size called 'M,L'", async () => {
    await getFilteredProducts({ query: { sizes: "M,L", colors: "red,blue" } } as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(where.sizes).toEqual({ hasSome: ["M", "L"] });
    expect(where.colors).toEqual({ hasSome: ["red", "blue"] });
  });

  it("the offers listing splits them too", async () => {
    await getFilteredEvents({ query: { sizes: "M,L" } } as any, makeRes(), next);
    expect(db.products.findMany.mock.calls[0][0].where.sizes).toEqual({ hasSome: ["M", "L"] });
  });

  it("today's deals splits them too", async () => {
    await getTodaysDeals({ query: { sizes: "M,L" } } as any, makeRes(), next);
    expect(db.products.findMany.mock.calls[0][0].where.sizes).toEqual({ hasSome: ["M", "L"] });
  });
});

describe("shop sorting", () => {
  const orderFor = async (sortBy: string) => {
    await getFilteredShops({ query: { sortBy } } as any, makeRes(), next);
    return db.shops.findMany.mock.calls[db.shops.findMany.mock.calls.length - 1][0].orderBy;
  };

  it("understands every option the shops page offers", async () => {
    expect(await orderFor("name_asc")).toEqual({ name: "asc" });
    expect(await orderFor("name_desc")).toEqual({ name: "desc" });
    expect(await orderFor("rating_high")).toEqual({ ratings: "desc" });
    expect(await orderFor("rating_low")).toEqual({ ratings: "asc" });
    expect(await orderFor("followers_high")).toEqual({ followers: { _count: "desc" } });
    expect(await orderFor("followers_low")).toEqual({ followers: { _count: "asc" } });
    expect(await orderFor("oldest")).toEqual({ createdAt: "asc" });
    expect(await orderFor("newest")).toEqual({ createdAt: "desc" });
  });
});

describe("searchAdvanced filters", () => {
  it("applies the brand the search bar sends", async () => {
    await searchAdvanced({ query: { brand: "Zeyad's Ceramics" } } as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(where.brand).toEqual({ contains: "Zeyad's Ceramics", mode: "insensitive" });
  });

  it("does not add a stock filter when the switch was turned off", async () => {
    await searchAdvanced({ query: { inStock: "false" } } as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(where.stock).toBeUndefined();
  });

  it("still narrows to in-stock products when asked", async () => {
    await searchAdvanced({ query: { inStock: "true" } } as any, makeRes(), next);
    expect(db.products.findMany.mock.calls[0][0].where.stock).toEqual({ gt: 0 });
  });
});

describe("search suggestions", () => {
  it("accepts ordinary punctuation instead of calling it an attack", async () => {
    const res = makeRes();
    await getSearchSuggestions({ query: { q: "(set)" } } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(400);
  });

  it("still rejects the input the check exists for", async () => {
    const res = makeRes();
    await getSearchSuggestions({ query: { q: "lamp'; drop" } } as any, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe("price sorting", () => {
  it("ranks by what the buyer pays, not by a missing sale price", async () => {
    db.products.findMany.mockResolvedValue([
      { id: "full", title: "Lamp", short_description: "", category: "Home Decor", tags: [], sale_price: null, regular_price: 80, totalSales: 0, ratings: 0, createdAt: new Date("2026-01-01") },
      { id: "sale", title: "Lamp sale", short_description: "", category: "Home Decor", tags: [], sale_price: 120, regular_price: 200, totalSales: 0, ratings: 0, createdAt: new Date("2026-01-01") },
    ]);
    const res = makeRes();
    await searchAdvanced(
      { query: { query: "lamp", sortBy: "price_low", inStock: "false" } } as any,
      res,
      next,
    );
    const body = res.json.mock.calls[0][0];
    // 80 (no sale price) comes before 120 (on sale), instead of 0 before 120.
    expect(body.products.map((p: any) => p.id)).toEqual(["full", "sale"]);
  });
});
