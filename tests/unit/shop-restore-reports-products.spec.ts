// The seller's own restore path, same question: what did it actually bring back?
//
// The products write and the still-hidden count are both inside the transaction,
// so the count is taken after the restore rather than beside it.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn(() => Promise.resolve({})) },
    shops: { update: jest.fn(() => Promise.resolve({})) },
    products: {
      updateMany: jest.fn(() => Promise.resolve({ count: 0 })),
      count: jest.fn(() => Promise.resolve(0)),
    },
    $transaction: jest.fn(),
  },
}));

import prisma from "@packages/libs/prisma";
import { restoreShop } from "../../apps/seller-service/src/controllers/seller/shop";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (broughtBack: number, stillHidden: number) => {
  const deletedAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  db.sellers.findUnique.mockResolvedValue({ id: "s1", deletedAt, shop: { id: "shop1" } });
  db.$transaction.mockResolvedValue([{}, {}, { count: broughtBack }, stillHidden]);
  const res = makeRes();
  const next = jest.fn();
  await restoreShop({ seller: { id: "s1" } } as any, res, next);
  return { res, next, message: res.json.mock.calls[0]?.[0]?.message };
};

beforeEach(() => jest.clearAllMocks());

it("says how many products came back", async () => {
  const { message } = await run(2, 0);
  expect(message).toBe("Shop and seller restored, and 2 products brought back.");
});

it("says nothing needed restoring when the shop had nothing hidden", async () => {
  const { message } = await run(0, 0);
  expect(message).toBe("Shop and seller restored; no products were hidden.");
});

it("does not claim products came back when the restore matched nothing and rows are still hidden", async () => {
  const { message } = await run(0, 5);
  expect(message).toMatch(/no products matched the restore and 5 are still hidden/);
});
