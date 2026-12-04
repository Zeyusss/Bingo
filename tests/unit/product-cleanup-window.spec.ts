// Product cleanup: a product revived between the snapshot and the delete must
// not lose its cart and wishlist rows, and must not be deleted.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: {}, cart_items: {}, wishlist_items: {} },
}));

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));

import { runProductCleanup } from "../../apps/product-service/src/jobs/product-cron.job";

const makeDeps = (stillDoomed: string[]) => {
  const db = {
    products: {
      findMany: jest
        .fn()
        .mockResolvedValueOnce([{ id: "p1" }, { id: "p2" }]) // snapshot
        .mockResolvedValueOnce(stillDoomed.map((id) => ({ id }))), // re-read
      deleteMany: jest.fn().mockResolvedValue({ count: stillDoomed.length }),
    },
    cart_items: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    wishlist_items: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    productReviews: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    productAnalytics: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    stock_reservations: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
  return { db, deps: { prisma: db as any, recordJobRun: jest.fn().mockResolvedValue(undefined) } };
};

describe("runProductCleanup", () => {
  it("only touches products that are still doomed when it deletes", async () => {
    // p1 was revived between the two reads.
    const { db, deps } = makeDeps(["p2"]);

    await runProductCleanup(deps as any);

    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({ where: { productId: { in: ["p2"] } } });
    expect(db.wishlist_items.deleteMany).toHaveBeenCalledWith({ where: { productId: { in: ["p2"] } } });
    // The rows that are not relations on the product, so nothing cascades.
    expect(db.productReviews.deleteMany).toHaveBeenCalledWith({ where: { productsId: { in: ["p2"] } } });
    expect(db.productAnalytics.deleteMany).toHaveBeenCalledWith({ where: { productId: { in: ["p2"] } } });
    expect(db.stock_reservations.deleteMany).toHaveBeenCalledWith({ where: { productId: { in: ["p2"] } } });
    expect(db.products.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ["p2"] } }) }),
    );
    expect(deps.recordJobRun).toHaveBeenCalledWith(
      "product_deletion_cleanup",
      expect.objectContaining({ status: "Success" }),
    );
  });

  it("does nothing at all when every candidate was revived", async () => {
    const { db, deps } = makeDeps([]);

    await runProductCleanup(deps as any);

    expect(db.cart_items.deleteMany).not.toHaveBeenCalled();
    expect(db.wishlist_items.deleteMany).not.toHaveBeenCalled();
    expect(db.products.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: [] } }) }),
    );
  });
});
