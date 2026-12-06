// The product cleanup cron hard-deletes soft-deleted products nobody ordered.
// A cart row can outlive one, and the reader used to dereference the missing
// product: `item.product.isDeleted` on null threw, and the whole cart endpoint
// 500'd for that buyer.
//
// The reader also deleted those rows, which made a GET change state - the one
// case neither SameSite=Lax nor the gateway's Origin check covers, since both
// only stop cross-site POSTs. The read now only leaves the row out of the
// response; the delete moved to the write paths (add, update, remove) and to a
// weekly sweep, both in utils/cart-prune.ts. These tests pin both halves.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    cart_items: { findMany: jest.fn(), deleteMany: jest.fn() },
    products: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { addToCart, getCartItems } from "../../apps/product-service/src/controllers/cart";
import { pruneDeadCartLines, sweepOrphanedCartLines } from "../../apps/product-service/src/utils/cart-prune";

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
  it("answers instead of throwing, and leaves the dead row out of the response", async () => {
    db.cart_items.findMany.mockResolvedValue([
      live,
      { id: "ci-2", quantity: 1, createdAt: new Date(), product: null },
    ]);

    const res = makeRes();
    await getCartItems({ user: { id: "user-1" } } as any, res);

    expect(res.json).toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].cart.map((i: any) => i.id)).toEqual(["p-1"]);
  });

  it("leaves soft-deleted products out of the response too", async () => {
    db.cart_items.findMany.mockResolvedValue([
      { ...live, id: "ci-3", product: { ...live.product, isDeleted: true } },
    ]);

    const res = makeRes();
    await getCartItems({ user: { id: "user-1" } } as any, res);

    expect(res.json.mock.calls[0][0].cart).toEqual([]);
  });

  it("does not write: a GET must not change state", async () => {
    db.cart_items.findMany.mockResolvedValue([
      live,
      { id: "ci-2", quantity: 1, createdAt: new Date(), product: null },
      { ...live, id: "ci-3", product: { ...live.product, isDeleted: true } },
    ]);

    const res = makeRes();
    await getCartItems({ user: { id: "user-1" } } as any, res);

    expect(db.cart_items.deleteMany).not.toHaveBeenCalled();
  });
});

describe("pruneDeadCartLines, on the paths that write", () => {
  it("deletes only the lines whose product is deleted or gone", async () => {
    db.cart_items.findMany.mockResolvedValue([
      { id: "ci-1", productId: "p-1" }, // live
      { id: "ci-2", productId: "p-2" }, // soft-deleted product
      { id: "ci-3", productId: "p-3" }, // product gone entirely
      { id: "ci-4", productId: "p-4" }, // product written before isDeleted existed
    ]);
    db.products.findMany.mockResolvedValue([
      { id: "p-1", isDeleted: false },
      { id: "p-2", isDeleted: true },
      { id: "p-4" },
    ]);
    db.cart_items.deleteMany.mockResolvedValue({ count: 2 });

    await expect(pruneDeadCartLines("user-1")).resolves.toBe(2);
    // One query for the buyer's lines, one for their products: the decision is
    // made in code, because a Prisma predicate on an optional isDeleted cannot
    // match the row where it was never written.
    expect(db.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["p-1", "p-2", "p-3", "p-4"] } },
      select: { id: true, isDeleted: true },
    });
    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ci-2", "ci-3"] } } });
  });

  it("writes nothing when every line is alive", async () => {
    db.cart_items.findMany.mockResolvedValue([{ id: "ci-1", productId: "p-1" }]);
    db.products.findMany.mockResolvedValue([{ id: "p-1", isDeleted: false }]);

    await expect(pruneDeadCartLines("user-1")).resolves.toBe(0);
    expect(db.cart_items.deleteMany).not.toHaveBeenCalled();
  });

  it("does nothing for a request without a user", async () => {
    await expect(pruneDeadCartLines("")).resolves.toBe(0);
    expect(db.cart_items.findMany).not.toHaveBeenCalled();
  });
});

describe("sweepOrphanedCartLines, for the carts nobody writes to", () => {
  it("pages by id cursor instead of loading every cart at once", async () => {
    db.cart_items.findMany
      .mockResolvedValueOnce([{ id: "ci-1", productId: "p-1" }, { id: "ci-2", productId: "p-2" }])
      .mockResolvedValueOnce([{ id: "ci-3", productId: "p-3" }]);
    db.products.findMany
      .mockResolvedValueOnce([{ id: "p-1", isDeleted: false }])
      .mockResolvedValueOnce([]);
    db.cart_items.deleteMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });

    await expect(sweepOrphanedCartLines(2)).resolves.toBe(2);
    expect(db.cart_items.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: { id: "ci-2" }, skip: 1, take: 2 }),
    );
    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ci-2"] } } });
    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ci-3"] } } });
  });
});

describe("prune runs on writes only, after validation", () => {
  it("does not prune a request that is about to be rejected", async () => {
    const res = makeRes();
    await addToCart({ user: { id: "user-1" }, body: {} } as any, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.cart_items.findMany).not.toHaveBeenCalled();
  });
});
