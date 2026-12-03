// Deleting a shop is a soft delete, refused while the shop has open orders.
const tx = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn() },
    shops: { update: jest.fn() },
    products: { updateMany: jest.fn() },
    orders: { findFirst: jest.fn() },
    $transaction: (ops: any) => { tx(ops); return Promise.resolve([]); },
  },
}));
jest.mock("@packages/utils/slug", () => ({ isValidSlug: () => true }));

import prisma from "@packages/libs/prisma";
import { deleteShop } from "../../apps/seller-service/src/controllers/seller/shop";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async () => {
  db.sellers.findUnique.mockResolvedValue({ id: "s1", shop: { id: "shop1" } });
  const res = makeRes();
  const next = jest.fn();
  await deleteShop({ seller: { id: "s1" }, body: {} } as any, res, next);
  return { res, next };
};

beforeEach(() => jest.clearAllMocks());

it("refuses while the shop has an open order, and changes nothing", async () => {
  db.orders.findFirst.mockResolvedValue({ id: "o1" });
  const { res, next } = await run();
  expect(next.mock.calls[0][0].message).toMatch(/open orders/);
  expect(res.status).not.toHaveBeenCalled();
  expect(tx).not.toHaveBeenCalled();
});

it("looks only at paid or pending orders that are not delivered or cancelled", async () => {
  db.orders.findFirst.mockResolvedValue(null);
  await run();
  const where = db.orders.findFirst.mock.calls[0][0].where;
  expect(where.shopId).toBe("shop1");
  expect(where.status).toEqual({ in: ["Paid", "Pending"] });
  expect(JSON.stringify(where.OR)).toContain("Delivered");
});

it("soft deletes: sets a date 28 days out, hard-removes nothing", async () => {
  db.orders.findFirst.mockResolvedValue(null);
  const { res } = await run();
  expect(res.status).toHaveBeenCalledWith(200);
  const body = res.json.mock.calls[0][0];
  const days = (new Date(body.deletionDate).getTime() - Date.now()) / 86400000;
  expect(days).toBeGreaterThan(27.9);
  expect(days).toBeLessThan(28.1);
  expect(body.message).toMatch(/restore/);
});
