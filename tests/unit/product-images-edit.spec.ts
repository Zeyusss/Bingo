// Editing the images of an existing product: add, remove, reorder.
import { applyProductImages, ProductImagesError } from "../../apps/product-service/src/utils/product-images";

const img = (fileId: string) => ({ fileId, file_url: `https://ik/${fileId}.webp` });

const makeDb = (opts: {
  current?: Array<{ id: string; file_id: string }>;
  uploads?: Array<{ id: string; file_id: string; shopId: string | null; productsId: string | null }>;
  others?: Array<{ id: string }>;
  avatar?: Array<{ id: string }>;
}) => {
  const findMany = jest.fn(async ({ where }: any) => {
    if (where.productsId === "p1") return opts.current ?? [];
    if (where.file_id?.in) return opts.uploads ?? [];
    if (where.id?.notIn) return opts.others ?? [];
    if (where.id?.in && where.OR) return opts.avatar ?? [];
    return [];
  });
  return {
    images: {
      findMany,
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
};

const run = (db: any, desired: any[], deleteImageFile = jest.fn().mockResolvedValue({})) =>
  applyProductImages(db, { productId: "p1", shopId: "s1", desired, deleteImageFile });

describe("applyProductImages", () => {
  it("reorders by writing positions in the given order", async () => {
    const db = makeDb({ current: [{ id: "r1", file_id: "a" }, { id: "r2", file_id: "b" }] });
    const del = jest.fn();
    await run(db, [img("b"), img("a")], del);
    expect(db.images.updateMany).toHaveBeenCalledWith({ where: { file_id: "b", productsId: "p1" }, data: { position: 0 } });
    expect(db.images.updateMany).toHaveBeenCalledWith({ where: { file_id: "a", productsId: "p1" }, data: { position: 1 } });
    expect(del).not.toHaveBeenCalled();
    expect(db.images.deleteMany).not.toHaveBeenCalled();
  });

  it("attaches an unattached upload of this shop", async () => {
    const db = makeDb({
      current: [{ id: "r1", file_id: "a" }],
      uploads: [{ id: "u1", file_id: "n", shopId: "s1", productsId: null }],
    });
    const result = await run(db, [img("a"), img("n")]);
    expect(result.added).toBe(1);
    // the update names the row, so a second copy of the file cannot ride along
    expect(db.images.updateMany).toHaveBeenCalledWith({ where: { id: "u1", OR: expect.any(Array) }, data: { productsId: "p1" } });
  });

  it("refuses a file another shop uploaded, or one already on a product, or one with no row", async () => {
    for (const uploads of [
      [{ id: "u1", file_id: "n", shopId: "other", productsId: null }],
      [{ id: "u1", file_id: "n", shopId: "s1", productsId: "p9" }],
      [],
    ]) {
      const db = makeDb({ current: [{ id: "r1", file_id: "a" }], uploads });
      await expect(run(db, [img("a"), img("n")])).rejects.toBeInstanceOf(ProductImagesError);
      expect(db.images.updateMany).not.toHaveBeenCalled();
    }
  });

  it("refuses the same file twice", async () => {
    await expect(run(makeDb({}), [img("a"), img("a")])).rejects.toBeInstanceOf(ProductImagesError);
  });

  it("detaches a removed image, deletes its ImageKit file and rows when nothing else uses it", async () => {
    const db = makeDb({ current: [{ id: "r1", file_id: "a" }, { id: "r2", file_id: "b" }] });
    const del = jest.fn().mockResolvedValue({});
    const result = await run(db, [img("a")], del);
    expect(db.images.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["r2"] } }, data: { productsId: null, position: null, shopId: "s1" } });
    expect(del).toHaveBeenCalledWith("b");
    expect(db.images.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r2"] } } });
    expect(result).toMatchObject({ removed: 1, filesDeleted: 1, filesKept: 0 });
  });

  it("does not delete a file another row still uses, only this row", async () => {
    const db = makeDb({ current: [{ id: "r1", file_id: "a" }, { id: "r2", file_id: "b" }], others: [{ id: "x" }] });
    const del = jest.fn();
    await run(db, [img("a")], del);
    expect(del).not.toHaveBeenCalled();
    expect(db.images.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r2"] } } });
  });

  it("treats an ImageKit file-not-found as already deleted", async () => {
    const db = makeDb({ current: [{ id: "r1", file_id: "a" }, { id: "r2", file_id: "b" }] });
    const gone: any = new Error("not found");
    gone.$ResponseMetadata = { statusCode: 404 };
    await run(db, [img("a")], jest.fn().mockRejectedValue(gone));
    expect(db.images.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["r2"] } } });
  });

  it("keeps the detached row when ImageKit refuses, so the leftover stays visible", async () => {
    const db = makeDb({ current: [{ id: "r1", file_id: "a" }, { id: "r2", file_id: "b" }] });
    const result = await run(db, [img("a")], jest.fn().mockRejectedValue(new Error("boom")));
    expect(db.images.deleteMany).not.toHaveBeenCalled();
    expect(result.filesKept).toBe(1);
  });

  it("never deletes a row an avatar points to", async () => {
    const db = makeDb({ current: [{ id: "r1", file_id: "a" }, { id: "r2", file_id: "b" }], avatar: [{ id: "r2" }] });
    const del = jest.fn();
    await run(db, [img("a")], del);
    expect(del).not.toHaveBeenCalled();
    expect(db.images.deleteMany).not.toHaveBeenCalled();
  });

  it("returns 409 and removes nothing when another product claimed the upload first", async () => {
    const db = makeDb({
      current: [{ id: "r1", file_id: "a" }],
      uploads: [{ id: "u1", file_id: "n", shopId: "s1", productsId: null }],
    });
    db.images.updateMany.mockResolvedValue({ count: 0 });
    const del = jest.fn();
    // Captured rather than matched three times: one call, so the assertions are about one refusal
    // and the run cannot be re-driven into a different state by the second expect.
    let refused: any = null;
    try {
      await run(db, [img("n")], del);
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ status: 409 });
    // The sentence the seller reads, asserted because the branch knows one thing and not two: the
    // file is not free to attach for this shop, and the read cannot say whether another product of
    // this shop holds it or the row belongs elsewhere. So it offers both causes and only ways out
    // that work for either of them, instead of asserting a product it cannot identify. It does not
    // send the seller to a reload that re-reads the same conflict, and it does not send them to
    // "the product that has it": when that product belongs to another shop it is not a page this
    // seller can open, so the route held for one cause and not the other.
    expect(refused.message).toContain("This image was not added");
    expect(refused.message).toContain("it is already attached to another product");
    expect(refused.message).toContain("it is not one of this shop's uploads");
    // The route that works for both causes: the upload control on the same form.
    expect(refused.message).toContain("Choose a different image");
    // And the one for a seller who is sure the image is theirs. Named in words, not linked:
    // seller-ui has no support route.
    expect(refused.message).toContain("contact support");
    expect(refused.message).not.toContain("remove it from the product that has it");
    expect(refused.message).not.toMatch(/Reload/i);
    expect(del).not.toHaveBeenCalled();
    expect(db.images.deleteMany).not.toHaveBeenCalled();
    // the old image is never detached
    expect(db.images.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ position: null }) }),
    );
  });

  it("attaches one row when an old database holds the same file twice", async () => {
    const db = makeDb({
      current: [],
      uploads: [
        { id: "u1", file_id: "n", shopId: "s1", productsId: null },
        { id: "u2", file_id: "n", shopId: "s1", productsId: null },
      ],
    });
    const result = await run(db, [img("n")]);
    expect(result.added).toBe(1);
    expect(db.images.updateMany).toHaveBeenCalledWith({ where: { id: "u1", OR: expect.any(Array) }, data: { productsId: "p1" } });
    expect(db.images.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "u2" }) }));
  });

  it("undoes the attaches already made when a later one loses the race", async () => {
    const db = makeDb({
      current: [{ id: "r1", file_id: "a" }],
      uploads: [
        { id: "u1", file_id: "n", shopId: "s1", productsId: null },
        { id: "u2", file_id: "m", shopId: "s1", productsId: null },
      ],
    });
    db.images.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    await expect(run(db, [img("n"), img("m")])).rejects.toMatchObject({ status: 409 });
    expect(db.images.updateMany).toHaveBeenCalledWith({ where: { file_id: "n", productsId: "p1" }, data: { productsId: null } });
    expect(db.images.deleteMany).not.toHaveBeenCalled();
  });
});
