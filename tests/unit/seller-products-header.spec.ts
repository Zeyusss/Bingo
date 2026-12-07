// Row 419. The seller products header "In Stock: N | Out of Stock: M" counted the
// whole shop with no soft-delete condition and none of the list's filters, so it
// could exceed the "{N} products" printed beside it, in the default view as well
// as under a filter. The two counts now run over the list's own where (search,
// status, category, not deleted), with only the stock arm swapped, so in stock
// plus out of stock is the list's own total whenever the list is not narrowed by
// stock.
//
// The fake database applies the where clauses the code sends to plain rows.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findMany: jest.fn(), count: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { getShopProducts } from "../../apps/product-service/src/controllers/product/products";

const db = prisma as any;

const matches = (row: any, where: any = {}): boolean =>
  Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === "OR") return cond.some((c: any) => matches(row, c));
    if (key === "AND") return cond.every((c: any) => matches(row, c));
    const v = row[key];
    if (cond !== null && typeof cond === "object") {
      if ("not" in cond) return v !== undefined && v !== cond.not;
      if ("isSet" in cond) return (v !== undefined) === cond.isSet;
      if ("gt" in cond) return v > cond.gt;
      if ("lte" in cond) return v <= cond.lte;
      if ("contains" in cond)
        return typeof v === "string" && v.toLowerCase().includes(String(cond.contains).toLowerCase());
      if ("has" in cond) return Array.isArray(v) && v.includes(cond.has);
    }
    return v === cond;
  });

const P = (id: string, stock: number, category: string, extra: any = {}) => ({
  id, shopId: "shop-1", stock, category, status: "Active", isDeleted: false, tags: [], ...extra,
});
const PRODUCTS = [
  P("in-lamps", 5, "Lamps"),
  P("in-lamps-2", 2, "Lamps"),
  P("out-lamps", 0, "Lamps"),
  P("in-rugs", 9, "Rugs"),
  P("out-rugs", 0, "Rugs"),
  P("deleted-in", 4, "Lamps", { isDeleted: true }),
  P("deleted-out", 0, "Rugs", { isDeleted: true }),
  { ...P("other-shop", 3, "Lamps"), shopId: "shop-2" },
];

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (query: any = {}) => {
  const res = makeRes();
  await getShopProducts(
    { query, seller: { shop: { id: "shop-1" } } } as any,
    res,
    jest.fn(),
  );
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockImplementation(async ({ where, skip = 0, take }: any) =>
    PRODUCTS.filter((r) => matches(r, where)).slice(skip, take === undefined ? undefined : skip + take),
  );
  db.products.count.mockImplementation(async ({ where }: any = {}) =>
    PRODUCTS.filter((r) => matches(r, where)).length,
  );
});

describe("seller products header", () => {
  it("default view: in stock plus out of stock is the list's total, deleted products excluded", async () => {
    const body = await call();
    // Five live products in the shop; the two deleted ones used to be counted.
    expect(body.pagination.total).toBe(5);
    expect(body.summary.inStockCount).toBe(3);
    expect(body.summary.outOfStockCount).toBe(2);
    expect(body.summary.inStockCount + body.summary.outOfStockCount).toBe(body.pagination.total);
  });

  it("with a category filter the header matches the list, not the whole shop", async () => {
    const body = await call({ category: "Lamps" });
    expect(body.pagination.total).toBe(3);
    expect(body.summary.inStockCount).toBe(2);
    expect(body.summary.outOfStockCount).toBe(1);
  });

  it("with a stock filter the list narrows but each header count stays the other filters' own", async () => {
    const body = await call({ category: "Lamps", stockStatus: "inStock" });
    expect(body.pagination.total).toBe(2);
    expect(body.summary.inStockCount).toBe(2);
    expect(body.summary.outOfStockCount).toBe(1);
  });

  it("summary.totalProducts is the list's total, not the page length", async () => {
    const res = makeRes();
    await getShopProducts(
      { query: { limit: "2" }, seller: { shop: { id: "shop-1" } } } as any,
      res,
      jest.fn(),
    );
    const body = res.json.mock.calls[0][0];
    expect(body.products).toHaveLength(2);
    expect(body.summary.totalProducts).toBe(5);
  });
});
