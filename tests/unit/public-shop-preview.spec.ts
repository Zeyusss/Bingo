// Public shop previews and product pages must not show Draft/Pending products.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn(), count: jest.fn(), findFirst: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    // getProductDetails reads the reviews to count them (row 321).
    productReviews: { findMany: jest.fn(), count: jest.fn() },
    orders: { findMany: jest.fn() },
    site_config: { findFirst: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerProducts } from "../../apps/seller-service/src/controllers/seller/products";
import { getSellerEvents } from "../../apps/seller-service/src/controllers/seller/events";
import { getProductDetails } from "../../apps/product-service/src/controllers/product/products";
import { getCategoriesWithCount } from "../../apps/product-service/src/controllers/product/categories";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();
const shopId = "64b7f0f0f0f0f0f0f0f0f0f0";

beforeEach(() => {
  (prisma as any).sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  (prisma as any).shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([]);
  db.products.count.mockResolvedValue(0);
  db.products.findFirst.mockResolvedValue(null);
  db.site_config.findFirst.mockResolvedValue({
    categories: ["Pottery"],
    subCategories: { Pottery: [] },
  });
});

it("getSellerProducts only previews Active products", async () => {
  await getSellerProducts({ params: { id: shopId }, query: {} }, makeRes(), next);
  expect(db.products.findMany.mock.calls[0][0].where.status).toBe("Active");
  expect(db.products.count.mock.calls[0][0].where.status).toBe("Active");
});

it("getSellerEvents and its counters only count Active products", async () => {
  await getSellerEvents({ params: { id: shopId }, query: {} }, makeRes(), next);
  expect(db.products.findMany.mock.calls[0][0].where.status).toBe("Active");
  for (const call of db.products.count.mock.calls) {
    expect(call[0].where.status).toBe("Active");
  }
});

it("getProductDetails only serves Active products", async () => {
  await getProductDetails({ params: { slug: "mug" } }, makeRes(), next);
  expect(db.products.findFirst.mock.calls[0][0].where.status).toBe("Active");
});

it("category counts only count Active products", async () => {
  await getCategoriesWithCount({} as any, makeRes(), next);
  expect(db.products.count.mock.calls[0][0].where.status).toBe("Active");
});
