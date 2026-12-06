// A product is public only when its shop is. The listings, search and the
// category counts read products directly, so a deleted shop, a blocked seller
// or a revoked verification left its products on sale everywhere.
//
// The visibility is resolved with scalar queries (sellers, their shops) and the
// products query gets `shopId: { in: [...] }`. A nested relation filter here
// returned 500 from the real API while the unit tests passed.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: {
      findMany: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
      findFirst: jest.fn(),
    },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    // getProductDetails reads the reviews to count them (row 321).
    productReviews: { findMany: jest.fn(), count: jest.fn() },
    orders: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    site_config: { findFirst: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  visibleShopIds,
  visibleProductShopFilter,
} from "../../apps/product-service/src/utils/shop-visibility";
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
import {
  getSearchSuggestions,
  getSearchFilters,
} from "../../apps/product-service/src/controllers/product/search";
import { getProductDetails } from "../../apps/product-service/src/controllers/product/products";
import {
  getThreeProducts,
  getNewProducts,
  getBestSellersByCategory,
} from "../../apps/product-service/src/controllers/product/home";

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
  db.products.aggregate.mockResolvedValue({ _min: { sale_price: 0 }, _max: { sale_price: 500 } });
  db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  db.shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
});

const shopIdsIn = (where: any) => where?.shopId?.in;

describe("visibleShopIds", () => {
  it("keeps only live shops of verified, unblocked sellers", async () => {
    const ids = await visibleShopIds();
    expect(ids).toEqual(["shop-1"]);

    const sellerWhere = db.sellers.findMany.mock.calls[0][0].where;
    expect(sellerWhere.isVerified).toBe(true);
    expect(sellerWhere.isBlocked).toBe(false);

    const shopWhere = db.shops.findMany.mock.calls[0][0].where;
    expect(shopWhere.sellerId).toEqual({ in: ["seller-1"] });
  });

  it("answers with nothing when no seller is verified, without querying shops", async () => {
    db.sellers.findMany.mockResolvedValue([]);
    expect(await visibleShopIds()).toEqual([]);
    expect(db.shops.findMany).not.toHaveBeenCalled();
  });

  it("builds a products filter on shopId, not on a nested relation", async () => {
    const filter: any = await visibleProductShopFilter();
    expect(filter).toEqual({ shopId: { in: ["shop-1"] } });
    expect(filter.Shop).toBeUndefined();
  });
});

describe("every public product endpoint is limited to visible shops", () => {
  it("getAllProducts", async () => {
    await getAllProducts({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
    expect(shopIdsIn(db.products.count.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });

  it("getFilteredProducts", async () => {
    await getFilteredProducts({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
    expect(shopIdsIn(db.products.count.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });

  it("getFilteredEvents", async () => {
    await getFilteredEvents({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });

  it("getTodaysDeals", async () => {
    await getTodaysDeals({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });

  it("searchProducts", async () => {
    await searchProducts({ query: { q: "lamp" } } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });

  it("searchAdvanced", async () => {
    await searchAdvanced({ query: { query: "lamp" } } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });

  it("the category counts", async () => {
    db.site_config.findFirst.mockResolvedValue({ categories: ["Home Decor"] });
    await getCategoriesWithCount({} as any, makeRes(), next);
    const where = db.products.count.mock.calls[0][0].where;
    expect(where.category).toBe("Home Decor");
    expect(shopIdsIn(where)).toEqual(["shop-1"]);
  });

  it("the colour counts", async () => {
    await getColorsWithCount({} as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });
});

describe("deals search", () => {
  it("matches every word of a search, in the description too", async () => {
    await getTodaysDeals({ query: { search: "vintage lamp" } } as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(where.AND).toHaveLength(3);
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

describe("the rest of the public surface", () => {
  it("autocomplete suggestions", async () => {
    await getSearchSuggestions({ query: { q: "lamp" } } as any, makeRes(), next);
    const where = db.products.findMany.mock.calls[0][0].where;
    expect(shopIdsIn(where)).toEqual(["shop-1"]);
  });

  it("the sidebar facets (price ceiling and tags)", async () => {
    await getSearchFilters({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.aggregate.mock.calls[0][0].where)).toEqual(["shop-1"]);
    const tagQuery = db.products.findMany.mock.calls[0][0].where;
    expect(shopIdsIn(tagQuery)).toEqual(["shop-1"]);
  });

  it("the product page itself", async () => {
    db.products.findFirst.mockResolvedValue({
      id: "p1",
      slug: "lamp",
      title: "Lamp",
      detailed_description: "",
      Shop: { id: "shop-1", avatar: null },
      images: [],
    });
    await getProductDetails({ params: { slug: "lamp" } } as any, makeRes(), next);
    const where = db.products.findFirst.mock.calls[0][0].where;
    expect(where.slug).toBe("lamp");
    expect(shopIdsIn(where)).toEqual(["shop-1"]);
  });

  it("the homepage strips", async () => {
    await getThreeProducts({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
    jest.clearAllMocks();
    db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
    db.shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
    db.products.findMany.mockResolvedValue([]);
    await getNewProducts({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
    jest.clearAllMocks();
    db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
    db.shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
    db.products.findMany.mockResolvedValue([]);
    await getBestSellersByCategory({ query: {} } as any, makeRes(), next);
    expect(shopIdsIn(db.products.findMany.mock.calls[0][0].where)).toEqual(["shop-1"]);
  });
});
