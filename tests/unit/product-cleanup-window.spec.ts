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

jest.mock("@packages/libs/imagekit", () => ({ imagekit: { deleteFile: jest.fn() } }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));

import { cleanupPurgedProductImages, runProductCleanup } from "../../apps/product-service/src/jobs/product-cron.job";

const makeDeps = (stillDoomed: string[]) => {
  const db = {
    products: {
      findMany: jest
        .fn()
        .mockResolvedValueOnce([
          { id: "p1" },
          ...stillDoomed.filter((id) => id !== "p1").map((id) => ({ id })),
        ]) // snapshot
        .mockResolvedValueOnce(stillDoomed.map((id) => ({ id }))), // re-read
      deleteMany: jest.fn().mockResolvedValue({ count: stillDoomed.length }),
      // The purge never writes a product counter. Mocked so a test can say so.
      updateMany: jest.fn(),
    },
    cart_items: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    wishlist_items: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    productReviews: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    productAnalytics: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    stock_reservations: {
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    images: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
  return { db, deps: { prisma: db as any, recordJobRun: jest.fn().mockResolvedValue(undefined) } };
};

// Reservation rows answered the way Mongo answers the query: a filter on
// `state` matches only rows that carry that state, so a row with no state is
// invisible to a `state: "held"` filter and visible to an unfiltered one.
const answerRows = (
  db: any,
  rows: Array<{ productId: string; state?: string }>,
) =>
  db.stock_reservations.findMany.mockImplementation(async (args: any) =>
    rows.filter((row) =>
      args?.where?.state === undefined ? true : row.state === args.where.state,
    ),
  );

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
    // Only the rows of a product that is really gone, and only the terminal
    // ones: a released or committed row holds nothing, so removing it cannot
    // move a counter. A "transferred" row is a marker that keeps the units with
    // the session that took them, so it survives even a hard-deleted product.
    expect(db.stock_reservations.deleteMany).toHaveBeenCalledWith({
      where: { productId: { in: ["p2"] }, state: { in: ["released", "committed"] } },
    });
    expect(db.products.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ["p2"] } }) }),
    );
    expect(deps.recordJobRun).toHaveBeenCalledWith(
      "product_deletion_cleanup",
      expect.objectContaining({ status: "Success" }),
    );
  });

  it("leaves a product a session is still holding for the next run, counter and rows intact", async () => {
    const { db, deps } = makeDeps(["p2"]);
    db.stock_reservations.findMany.mockResolvedValue([{ productId: "p2", state: "held" }]);
    db.products.deleteMany.mockResolvedValue({ count: 0 });

    await runProductCleanup(deps as any);

    // Not purged at all, so nothing of it can be removed: its held row is the
    // only record that those units are reserved, and a restore can still bring
    // the product back inside its window.
    expect(db.products.deleteMany.mock.calls[0][0].where.id).toEqual({ in: [] });
    expect(db.stock_reservations.deleteMany).not.toHaveBeenCalled();
    // The counter those rows are counted in is never written, which is what
    // keeps reservedStock and the held rows in step.
    expect(db.products.updateMany).not.toHaveBeenCalled();
    expect(deps.recordJobRun).toHaveBeenCalledWith(
      "product_deletion_cleanup",
      expect.objectContaining({ details: expect.objectContaining({ deferredForReservations: 1 }) }),
    );
  });

  it("asks for every reservation row of the products it was about to purge", async () => {
    const { db, deps } = makeDeps(["p2"]);

    await runProductCleanup(deps as any);

    // Every row, not only the held ones: the gate is "all of them terminal", so
    // a row in any other state has to be seen.
    expect(db.stock_reservations.findMany).toHaveBeenCalledWith({
      where: { productId: { in: ["p2"] } },
      select: { productId: true, state: true },
    });
  });

  it("keeps a deferred product's reviews and cart rows, and deletes only the purged one's", async () => {
    // A product held by a session is still there and a restore can bring it back
    // inside its window, so its reviews and cart lines have to survive the run
    // that deferred it.
    const { db, deps } = makeDeps(["p2", "p3"]);
    answerRows(db, [
      { productId: "p2", state: "released" },
      { productId: "p3", state: "held" },
    ]);
    db.products.deleteMany.mockResolvedValue({ count: 1 });

    await runProductCleanup(deps as any);

    expect(db.cart_items.deleteMany).toHaveBeenCalledWith({ where: { productId: { in: ["p2"] } } });
    expect(db.wishlist_items.deleteMany).toHaveBeenCalledWith({ where: { productId: { in: ["p2"] } } });
    expect(db.productReviews.deleteMany).toHaveBeenCalledWith({ where: { productsId: { in: ["p2"] } } });
    expect(db.productAnalytics.deleteMany).toHaveBeenCalledWith({ where: { productId: { in: ["p2"] } } });
    expect(db.products.deleteMany.mock.calls[0][0].where.id).toEqual({ in: ["p2"] });
  });

  it("purges a product whose reservation rows are all terminal", async () => {
    const { db, deps } = makeDeps(["p2"]);
    answerRows(db, [
      { productId: "p2", state: "released" },
      { productId: "p2", state: "transferred" },
      { productId: "p2", state: "committed" },
    ]);

    await runProductCleanup(deps as any);

    expect(db.products.deleteMany.mock.calls[0][0].where.id).toEqual({ in: ["p2"] });
  });

  it("defers a product whose row has no state at all", async () => {
    // Mongo's notIn never matches an absent field, so a gate written the other
    // way round would purge exactly the row nobody can account for.
    const { db, deps } = makeDeps(["p2"]);
    answerRows(db, [{ productId: "p2" }]);
    db.products.deleteMany.mockResolvedValue({ count: 0 });

    await runProductCleanup(deps as any);

    expect(db.products.deleteMany.mock.calls[0][0].where.id).toEqual({ in: [] });
    expect(db.productReviews.deleteMany).not.toHaveBeenCalled();
  });

  it("defers a product whose row is in a state it does not know", async () => {
    const { db, deps } = makeDeps(["p2"]);
    answerRows(db, [{ productId: "p2", state: "parked" }]);
    db.products.deleteMany.mockResolvedValue({ count: 0 });

    await runProductCleanup(deps as any);

    expect(db.products.deleteMany.mock.calls[0][0].where.id).toEqual({ in: [] });
    expect(db.cart_items.deleteMany).not.toHaveBeenCalled();
  });

  it("removes a purged product's terminal rows only after the product is gone", async () => {
    const { db, deps } = makeDeps(["p2"]);

    await runProductCleanup(deps as any);

    expect(db.products.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      db.stock_reservations.deleteMany.mock.invocationCallOrder[0],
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

describe("cleanupPurgedProductImages", () => {
  const makeDb = (rows: any[], shared: any[]) => ({
    images: {
      findMany: jest.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(shared),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  });

  it("does nothing for no purged products", async () => {
    const db = makeDb([], []);
    const del = jest.fn();
    expect(await cleanupPurgedProductImages(db, [], del)).toEqual({ rows: 0, files: 0, failed: 0 });
    expect(db.images.findMany).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it("deletes the file and the rows of a purged product", async () => {
    const db = makeDb([{ id: "i1", file_id: "f1" }, { id: "i2", file_id: "f2" }], []);
    const del = jest.fn().mockResolvedValue({});
    const out = await cleanupPurgedProductImages(db, ["p1"], del);
    expect(del).toHaveBeenCalledWith("f1");
    expect(del).toHaveBeenCalledWith("f2");
    expect(db.images.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["i1", "i2"] } } });
    expect(out).toEqual({ rows: 2, files: 2, failed: 0 });
  });

  it("looks only at rows not attached to an avatar", async () => {
    const db = makeDb([{ id: "i1", file_id: "f1" }], []);
    await cleanupPurgedProductImages(db, ["p1"], jest.fn().mockResolvedValue({}));
    expect(db.images.findMany.mock.calls[0][0].where).toEqual({
      productsId: { in: ["p1"] },
      shopAvatars: { none: {} },
      userAvatars: { none: {} },
    });
  });

  it("keeps a file that another row (another shop, product or avatar) still uses, but drops this product's row", async () => {
    const db = makeDb([{ id: "i1", file_id: "shared" }, { id: "i2", file_id: "mine" }], [{ file_id: "shared" }]);
    const del = jest.fn().mockResolvedValue({});
    const out = await cleanupPurgedProductImages(db, ["p1"], del);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith("mine");
    expect(db.images.findMany.mock.calls[1][0].where).toEqual({
      file_id: { in: ["shared", "mine"] },
      id: { notIn: ["i1", "i2"] },
    });
    expect(db.images.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["i1", "i2"] } } });
    expect(out).toEqual({ rows: 2, files: 1, failed: 0 });
  });

  it("keeps the rows of a file ImageKit would not delete", async () => {
    const db = makeDb([{ id: "i1", file_id: "bad" }, { id: "i2", file_id: "ok" }], []);
    const del = jest.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({});
    const out = await cleanupPurgedProductImages(db, ["p1"], del);
    expect(db.images.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["i2"] } } });
    expect(out).toEqual({ rows: 1, files: 1, failed: 1 });
  });

  it("treats an ImageKit file-not-found (404) as already deleted, so its rows go", async () => {
    const db = makeDb([{ id: "i1", file_id: "gone" }, { id: "i2", file_id: "bad" }], []);
    const notFound = Object.defineProperty({ message: "file not found" }, "$ResponseMetadata", {
      value: { statusCode: 404 },
      enumerable: false,
    });
    const del = jest.fn().mockRejectedValueOnce(notFound).mockRejectedValueOnce(new Error("boom"));
    const out = await cleanupPurgedProductImages(db, ["p1"], del);
    expect(db.images.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["i1"] } } });
    expect(out).toEqual({ rows: 1, files: 0, failed: 1 });
  });

  it("the cleanup run removes images of purged products only after the products are deleted", async () => {
    const { db, deps } = makeDeps(["p2"]);
    db.images.findMany.mockResolvedValueOnce([{ id: "i9", file_id: "f9" }]).mockResolvedValueOnce([]);
    const del = jest.fn().mockResolvedValue({});
    await runProductCleanup({ ...deps, deleteImageFile: del } as any);
    expect(db.images.findMany.mock.calls[0][0].where.productsId).toEqual({ in: ["p2"] });
    expect(del).toHaveBeenCalledWith("f9");
    expect(db.products.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(del.mock.invocationCallOrder[0]);
  });
});
