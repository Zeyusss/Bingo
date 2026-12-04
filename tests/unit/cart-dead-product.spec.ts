// The product cleanup cron hard-deletes soft-deleted products nobody ordered.
// A cart row can outlive one, and the reader used to dereference the missing
// product: `item.product.isDeleted` on null threw, and the whole cart endpoint
// 500'd for that buyer.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    cart_items: { findMany: jest.fn(), deleteMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getCartItems } from "../../apps/product-service/src/controllers/cart";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const live = {
  id: "ci-1",
  quantity: 2,
  createdAt: new Date(),
  product: {
    id: "p-1",
    title: "Kettle",
    sale_price: 100,
    regular_price: 120,
    images: [],
    shopId: "s-1",
    stock: 5,
    slug: "kettle",
    isDeleted: false,
    status: "Active",
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  db.cart_items.deleteMany.mockResolvedValue({ count: 1 });
});

describe("getCartItems with a product that no longer exists", () => {
  it("answers instead of throwing, and drops the dead row", async () => {
    db.cart_items.findMany.mockResolvedValue([
      live,
      { id: "ci-2", quantity: 1, createdAt: new Date(), product: null },
    ]);

    const res = makeRes();
    await getCartItems({ user: { id: "user-1" } } as any, res);

    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ci-2"] } } });
    expect(res.json).toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].cart.map((i: any) => i.id)).toEqual(["p-1"]);
  });

  it("still drops soft-deleted products", async () => {
    db.cart_items.findMany.mockResolvedValue([
      { ...live, id: "ci-3", product: { ...live.product, isDeleted: true } },
    ]);

    const res = makeRes();
    await getCartItems({ user: { id: "user-1" } } as any, res);

    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ci-3"] } } });
    expect(res.json.mock.calls[0][0].cart).toEqual([]);
  });
});
