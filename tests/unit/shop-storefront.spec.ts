// The public storefront hides soft-deleted shops and counts live products only.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findFirst: jest.fn(), findUnique: jest.fn() },
    followers: { count: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
    products: { count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerInfo } from "../../apps/seller-service/src/controllers/seller/shop";
import { followShop } from "../../apps/seller-service/src/controllers/seller/follows";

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
  jest.clearAllMocks();
  db.followers.count.mockResolvedValue(0);
  db.products.count.mockResolvedValue(0);
});

it("getSellerInfo excludes soft-deleted shops and 404s on a miss", async () => {
  db.shops.findFirst.mockResolvedValue(null);
  const res = makeRes();
  await getSellerInfo({ params: { id: shopId } } as any, res, next);
  const where = db.shops.findFirst.mock.calls[0][0].where;
  // Checked by membership rather than by index: the guard moved to the head of
  // the AND list when it went through withProductNotDeleted, and an index pin
  // would have failed on that move while still passing if the clause vanished
  // from a different slot.
  expect(where.AND).toContainEqual({
    OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }],
  });
  expect(res.status).toHaveBeenCalledWith(404);
});

it("getSellerInfo counts only live Active products", async () => {
  db.shops.findFirst.mockResolvedValue({ id: shopId, name: "Mugs" });
  await getSellerInfo({ params: { id: shopId } } as any, makeRes(), next);
  for (const call of db.products.count.mock.calls) {
    expect(call[0].where.status).toBe("Active");
    expect(call[0].where.AND).toContainEqual({ OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }] });
  }
});

it("followShop refuses a soft-deleted shop", async () => {
  db.shops.findUnique.mockResolvedValue({ id: shopId, isDeleted: true });
  await followShop(
    { body: { shopId }, user: { id: "u1" } } as any,
    makeRes(),
    next,
  );
  expect(db.followers.create.mock.calls.length).toBe(0);
  expect(next.mock.calls[0][0].message).toMatch(/Shop not found/);
});
