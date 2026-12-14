// A shop was publicly listed the moment it was created, whatever the seller's
// verification state. An unverified seller cannot create products, so buyers
// landed on an empty page for a seller nobody had checked.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) },
    shops: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    followers: { count: jest.fn() },
    orders: { groupBy: jest.fn(), findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerInfo } from "../../apps/seller-service/src/controllers/seller/shop";
import { getFilteredShops } from "../../apps/product-service/src/controllers/product/listings";
import { topShops } from "../../apps/product-service/src/controllers/product/home";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const VERIFIED = { sellers: { is: { isVerified: true, isBlocked: false, isDeleted: { not: true } } } };

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findFirst.mockResolvedValue(null);
  db.shops.findMany.mockResolvedValue([]);
  db.followers.count.mockResolvedValue(0);
  db.orders.groupBy.mockResolvedValue([]);
  // The top-shops ranking reads rows, not a grouped sum, so it can subtract a
  // per-row refund; one ranked shop keeps the shops query on the path.
  db.orders.findMany.mockResolvedValue([
    { shopId: "shop-1", total: 10, refundedMinor: null, refundStatus: null },
  ]);
});

it("requires a verified seller on the storefront lookup", async () => {
  await getSellerInfo({ params: { id: "my-shop" } } as any, makeRes(), jest.fn());

  const where = db.shops.findFirst.mock.calls[0][0].where;
  expect(where.AND).toEqual(expect.arrayContaining([VERIFIED]));
});

it("requires a verified seller in the public shop list", async () => {
  await getFilteredShops({ query: {} } as any, makeRes(), jest.fn());

  const where = db.shops.findMany.mock.calls[0][0].where;
  expect(where.AND).toEqual(expect.arrayContaining([VERIFIED]));
});

it("requires a verified seller in the homepage top shops", async () => {
  await topShops({ query: {} } as any, makeRes(), jest.fn());

  const where = db.shops.findMany.mock.calls[0][0].where;
  expect(where.AND).toEqual(expect.arrayContaining([VERIFIED]));
});
