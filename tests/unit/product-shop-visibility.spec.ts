// A product is public only when its shop is. The listings, search and the
// category counts read products directly, so a deleted shop, a blocked seller
// or a revoked verification left its products on sale everywhere.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn(), count: jest.fn(), aggregate: jest.fn() },
    order_items: { findMany: jest.fn() },
    site_config: { findFirst: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { publicShopFilter } from "../../apps/product-service/src/controllers/product/shared";
import {
  getAllProducts,
  getFilteredProducts,
  getFilteredEvents,
  getTodaysDeals,
} from "../../apps/product-service/src/controllers/product/listings";
import {
  searchProducts,
  searchAdvanced,
} from "../../apps/product-service/src/controllers/product/search";
import {
  getCategoriesWithCount,
  getColorsWithCount,
} from "../../apps/product-service/src/controllers/product/categories";

const db = prisma as any;
const next = jest.fn();
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([]);
  db.products.count.mockResolvedValue(0);
});

describe("publicShopFilter", () => {
  it("requires a live shop, a verified seller and no block", () => {
    const filter: any = publicShopFilter();
    expect(filter.Shop.is.sellers.isVerified).toBe(true);
    expect(filter.Shop.is.sellers.isBlocked).toBe(false);
    expect(JSON.stringify(filter)).toContain("isDeleted");
  });
});

describe("listings only show products from public shops", () => {
  const hasShopFilter = (where: any) =>
    !!where?.Shop?.is?.sellers?.isVerified === true;

  it("getAllProducts", async () => {
    await getAllProducts({ query: {} } as any, makeRes(), next);
    expect(hasShopFilter(db.products.findMany.mock.calls[0][0].where)).toBe(true);
    expect(hasShopFilter(db.products.count.mock.calls[0][0].where)).toBe(true);
  });

  it("getFilteredProducts", async () => {
    await getFilteredProducts({ query: {} } as any, makeRes(), next);
    expect(hasShopFilter(db.products.findMany.mock.calls[0][0].where)).toBe(true);
    expect(hasShopFilter(db.products.count.mock.calls[0][0].where)).toBe(true);
  });

  it("getFilteredEvents", async () => {
    await getFilteredEvents({ query: {} } as any, makeRes(), next);
    expect(hasShopFilter(db.products.findMany.mock.calls[0][0].where)).toBe(true);
  });

  it("getTodaysDeals", async () => {
    await getTodaysDeals({ query: {} } as any, makeRes(), next);
    expect(hasShopFilter(db.products.findMany.mock.calls[0][0].where)).toBe(true);
  });

  it("searchProducts", async () => {
    await searchProducts({ query: { q: "lamp" } } as any, makeRes(), next);
    expect(hasShopFilter(db.products.findMany.mock.calls[0][0].where)).toBe(true);
  });

  it("searchAdvanced", async () => {
    await searchAdvanced({ query: { query: "lamp" } } as any, makeRes(), next);
    expect(hasShopFilter(db.products.findMany.mock.calls[0][0].where)).toBe(true);
  });
  });
});

describe("category counts", () => {
  it("counts only products a buyer could actually reach", async () => {
    db.site_config.findFirst.mockResolvedValue({ categories: ["Home Decor"] });
    await getCategoriesWithCount({} as any, makeRes(), next);
    const where = db.products.count.mock.calls[0][0].where;
    expect(where.category).toBe("Home Decor");
    expect(where.Shop.is.sellers.isVerified).toBe(true);
  });

  it("does not count colours of hidden shops either", async () => {
    await getColorsWithCount({} as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(where.Shop.is.sellers.isVerified).toBe(true);
  });
});
});

describe("deals search", () => {
  it("matches every word of a search, in the description too", async () => {
    await getTodaysDeals({ query: { search: "vintage lamp" } } as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(where.AND).toHaveLength(2);
    const flat = JSON.stringify(where.AND);
    expect(flat).toContain('"contains":"vintage"');
    expect(flat).toContain("detailed_description");
  });

  it("maps the category slug the deals page sends", async () => {
    await getTodaysDeals({ query: { categories: "home_decor" } } as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(where.category).toEqual({ in: ["Home Decor"] });
  });
});
