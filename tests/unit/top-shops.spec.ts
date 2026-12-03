// Top shops: only paid orders count, soft-deleted shops stay hidden.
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

it("counts only orders that were paid", async () => {
  await topShops({ query: {} } as any, makeRes(), jest.fn());
  expect(db.orders.groupBy.mock.calls[0][0].where.status).toEqual({
    in: ["Paid", "completed", "delivered", "shipped"],
  });
});

it("excludes soft-deleted shops", async () => {
  await topShops({ query: {} } as any, makeRes(), jest.fn());
  expect(db.shops.findMany.mock.calls[0][0].where.AND).toEqual([
    { OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }] },
  ]);
});
