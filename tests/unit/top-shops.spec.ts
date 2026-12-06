// Top shops: only paid orders count, the ranking is net of refunds, soft-deleted
// shops stay hidden, and so do shops whose seller is not verified.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { topShops } from "../../apps/product-service/src/controllers/product/home";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.shops.findMany.mockResolvedValue([]);
});

it("counts only paid orders that have not been deleted", async () => {
  await topShops({ query: {} } as any, makeRes(), jest.fn());
  const where = db.orders.findMany.mock.calls[0][0].where;
  expect(where.status).toBe("Paid");
  // saleOrderWhere excludes soft-deleted rows by default; a removed order should
  // not rank a shop in a table that hides it.
  expect(where.isDeleted).toBe(false);
});

it("excludes soft-deleted shops and unverified sellers", async () => {
  await topShops({ query: {} } as any, makeRes(), jest.fn());
  expect(db.shops.findMany.mock.calls[0][0].where.AND).toEqual([
    { OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }] },
    { sellers: { is: { isVerified: true, isBlocked: false, isDeleted: { not: true } } } },
  ]);
});

it("ranks on net, so a shop that refunded everything drops out", async () => {
  db.orders.findMany.mockResolvedValue([
    // shop-a took 100 and gave it all back; shop-b took 80 and kept it.
    { shopId: "shop-a", total: 100, refundedMinor: 10000, refundStatus: "refunded" },
    { shopId: "shop-b", total: 80, refundedMinor: null, refundStatus: null },
  ]);
  await topShops({ query: {} } as any, makeRes(), jest.fn());
  const ids = db.shops.findMany.mock.calls[0][0].where.id.in;
  expect(ids).toEqual(["shop-b"]);
});

it("ranks a partial refund below a smaller untouched sale", async () => {
  db.orders.findMany.mockResolvedValue([
    // 100 with 60 refunded nets to 40, so the 50 sale ranks above it.
    { shopId: "shop-a", total: 100, refundedMinor: 6000, refundStatus: "pending" },
    { shopId: "shop-b", total: 50, refundedMinor: null, refundStatus: null },
  ]);
  await topShops({ query: {} } as any, makeRes(), jest.fn());
  const ids = db.shops.findMany.mock.calls[0][0].where.id.in;
  expect(ids).toEqual(["shop-b", "shop-a"]);
});
