// Top shops: only paid orders count, soft-deleted shops stay hidden, and so do
// shops whose seller is not verified.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { groupBy: jest.fn() },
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
  db.orders.groupBy.mockResolvedValue([]);
  db.shops.findMany.mockResolvedValue([]);
});

it("counts only paid orders that have not been deleted", async () => {
  await topShops({ query: {} } as any, makeRes(), jest.fn());
  const where = db.orders.groupBy.mock.calls[0][0].where;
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
