// Restoring a seller brings back the products its retirement hid, and the handler
// now says what it actually brought back.
//
// Two zeros are different facts and only the code can tell them apart: a shop with
// nothing hidden needs no restore, and a shop whose rows are still hidden is a
// restore that missed. Before this, both answered "Seller, shop, and products
// restored".
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { update: jest.fn() },
    shops: { update: jest.fn() },
    products: { updateMany: jest.fn(), count: jest.fn() },
  },
}));
jest.mock("@packages/libs/user-view", () => ({
  pickFields: (row: any) => row,
  sellerView: () => ({}),
  sellerDetailSelect: () => ({}),
  userView: () => ({}),
}));
jest.mock("@packages/middleware/params", () => ({
  pathParam: (req: any, name: string) => req.params?.[name],
}));

import prisma from "@packages/libs/prisma";
import { restoreSeller } from "../../apps/admin-service/src/controllers/admin/sellers";

const db = prisma as any;
const sellerId = "65b1fc2600000000000000aa";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (broughtBack: number, stillHidden: number) => {
  db.sellers.update.mockResolvedValue({
    id: sellerId,
    email: "seller@example.com",
    shop: { id: "shop1", deletedAt: new Date() },
  });
  db.shops.update.mockResolvedValue({});
  db.products.updateMany.mockResolvedValue({ count: broughtBack });
  db.products.count.mockResolvedValue(stillHidden);
  const res = makeRes();
  const next = jest.fn();
  await restoreSeller({ params: { sellerId } } as any, res, next);
  return { res, next, message: res.json.mock.calls[0]?.[0]?.message };
};

beforeEach(() => jest.clearAllMocks());

it("says how many products came back", async () => {
  const { message } = await run(3, 0);
  expect(message).toBe("Seller, shop and 3 products restored");
});

it("says nothing needed restoring when the shop had nothing hidden", async () => {
  const { message } = await run(0, 0);
  expect(message).toBe("Seller and shop restored; no products were hidden");
});

it("does not claim products came back when the restore matched nothing and rows are still hidden", async () => {
  const { message } = await run(0, 4);
  expect(message).toMatch(/no products matched the restore and 4 are still hidden/);
});
