// Row 423. "Total Shop Product Value" added `sale_price || 0` for every live
// product, and sale_price is optional, so a shop that was not running a discount
// read 0 - most shops. A product's price is its sale price when it has one and its
// regular price otherwise, with a sale price capped at the regular price because a
// sale is a discount, never a surcharge (the rule order-service charges and the
// cart uses). The detail query now selects regular_price for it.
//
// What the figure is: the sum of the live products' unit prices. Whether "value"
// should instead weigh stock (price x stock) is a definition this fix does not
// change.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/admin-service/src/controllers/admin/seller-retirement", () => ({
  retireSeller: jest.fn(async () => ({})),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => ({})),
}));
jest.mock("@packages/libs/imagekit", () => ({
  __esModule: true,
  imagekit: { url: jest.fn(), upload: jest.fn(), deleteFile: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn() },
    productAnalytics: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerDetails } from "../../apps/admin-service/src/controllers/admin/sellers";

const db = prisma as any;
const sellerId = "64b7f0f0f0f0f0f0f0f0f0f0";

const run = async (products: any[]) => {
  db.sellers.findUnique.mockResolvedValue({
    id: sellerId,
    name: "S",
    email: "s@example.com",
    shop: { id: "shop1", products, followers: [], orders: [] },
  });
  db.productAnalytics.findMany.mockResolvedValue([]);
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await getSellerDetails({ params: { sellerId } } as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

const prod = (id: string, regular_price: number, sale_price?: number | null, extra: any = {}) => ({
  id, title: id, category: "c", regular_price, sale_price, createdAt: new Date(), isDeleted: false, ...extra,
});

beforeEach(() => jest.clearAllMocks());

describe("admin seller panel, Total Shop Product Value", () => {
  it("a shop with no sale prices reports the regular prices, not 0", async () => {
    const body = await run([prod("a", 80), prod("b", 20, null)]);
    expect(body.totalProductValue).toBe(100);
  });

  it("uses the sale price where there is one and skips deleted products", async () => {
    const body = await run([
      prod("a", 100, 50),
      prod("b", 80),
      prod("c", 999, undefined, { isDeleted: true }),
    ]);
    expect(body.totalProductValue).toBe(130);
  });

  it("never counts a sale price above the regular price", async () => {
    const body = await run([prod("a", 100, 150)]);
    expect(body.totalProductValue).toBe(100);
  });

  it("asks the database for regular_price, which the fallback needs", async () => {
    await run([]);
    const select = db.sellers.findUnique.mock.calls[0][0].select;
    expect(select.shop.select.products.select.regular_price).toBe(true);
  });
});
