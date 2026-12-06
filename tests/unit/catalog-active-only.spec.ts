// Public catalog endpoints must never return Draft or Pending products.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn(), count: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    shops: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  getAllProducts,
  getAllEvents,
  getFilteredProducts,
  getFilteredEvents,
  getTodaysDeals,
  getFilteredShops,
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
const call = (fn: any, query: any = {}) =>
  fn({ query } as any, makeRes(), next);

beforeEach(() => {
  (prisma as any).sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  (prisma as any).shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([]);
  db.products.count.mockResolvedValue(0);
  db.order_items.findMany.mockResolvedValue([]);
  db.shops.findMany.mockResolvedValue([]);
  db.shops.count.mockResolvedValue(0);
});

const whereUsed = () => db.products.findMany.mock.calls[0][0].where;

it("getAllProducts only lists Active products", async () => {
  await call(getAllProducts);
  expect(whereUsed().status).toBe("Active");
});

it("getAllEvents only lists Active products", async () => {
  await call(getAllEvents);
  expect(whereUsed().AND).toContainEqual({ status: "Active" });
});

it("getAllEvents only lists products from shops the public can see", async () => {
  // Row 161: the offers listing returned a blocked seller's events. Active
  // status alone is not the storefront rule; the shop has to be visible too.
  db.shops.findMany.mockResolvedValue([{ id: "shop-visible" }]);
  await call(getAllEvents);
  expect(whereUsed().shopId).toEqual({ in: ["shop-visible"] });
});

it("getFilteredProducts only lists Active products", async () => {
  await call(getFilteredProducts);
  expect(whereUsed().status).toBe("Active");
});

it("getFilteredEvents only lists Active products", async () => {
  await call(getFilteredEvents);
  expect(whereUsed().status).toBe("Active");
});

it("getTodaysDeals only lists Active products", async () => {
  await call(getTodaysDeals);
  expect(whereUsed().status).toBe("Active");
});

it("getTrendingProducts forces Active and ignores a status query value", async () => {
  await call(getTrendingProducts, { status: "Draft,Pending" });
  expect(whereUsed().status).toBe("Active");
});

it("getTrendingProducts only lists products from shops the public can see", async () => {
  // This case exists because the assertion above passed for the wrong reason:
  // status Active is not the storefront rule on its own, and a blocked seller's
  // product rode the trending rail while this file was green.
  db.shops.findMany.mockResolvedValue([{ id: "shop-visible" }]);
  await call(getTrendingProducts, { status: "Draft,Pending" });
  expect(whereUsed().shopId).toEqual({ in: ["shop-visible"] });
});

it("getFilteredShops drops non-string filter values", async () => {
  await call(getFilteredShops, { category: ["Pottery", { evil: 1 }] });
  const where = db.shops.findMany.mock.calls[0][0].where;
  expect(where.category.hasSome).toEqual(["Pottery"]);
});
