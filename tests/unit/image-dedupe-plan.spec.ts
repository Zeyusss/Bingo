// The plan that merges image rows sharing one file_id before the unique index.
const { planImageDedupe } = require("../../scripts/lib/image-dedupe-plan.js");

const row = (id: string, file_id: string, extra: any = {}) => ({
  id, file_id, shopId: null, userId: null, productsId: null, productShopId: null,
  shopAvatarOf: [], userAvatarOf: [], ...extra,
});

describe("planImageDedupe", () => {
  it("leaves files with one row alone", () => {
    const plan = planImageDedupe([row("1", "a"), row("2", "b")]);
    expect(plan).toMatchObject({ merges: [], conflicts: [], uniqueFiles: 2, totalRows: 2 });
  });

  it("keeps the row on the product and deletes the unattached copies", () => {
    const plan = planImageDedupe([
      row("1", "a", { shopId: "s1" }),
      row("2", "a", { shopId: "s1", productsId: "p1", productShopId: "s1" }),
      row("3", "a", { shopId: "s1" }),
    ]);
    expect(plan.merges).toEqual([
      { fileId: "a", keepRowId: "2", deleteRowIds: ["1", "3"], repoint: [], fill: {} },
    ]);
  });

  it("treats an avatar's owner as an owner, so one user's avatar is never merged into another's row", () => {
    // The avatar row carries no userId: it is only u2's because u2 points at it.
    const plan = planImageDedupe([
      row("1", "a", { userAvatarOf: ["u2"] }),
      row("2", "a", { userId: "u1" }),
    ]);
    expect(plan.merges).toEqual([]);
    expect(plan.conflicts).toMatchObject([{ fileId: "a", reason: "different owners", rowIds: ["1", "2"] }]);
  });

  it("merges an avatar row with a plain copy of the same owner", () => {
    const plan = planImageDedupe([
      row("1", "a", { userAvatarOf: ["u2"] }),
      row("2", "a", { userId: "u2" }),
    ]);
    expect(plan.merges[0]).toMatchObject({ keepRowId: "1", deleteRowIds: ["2"], repoint: [] });
  });

  it("keeps the oldest row when nothing is attached", () => {
    const plan = planImageDedupe([row("9", "a", { shopId: "s1" }), row("2", "a", { shopId: "s1" })]);
    expect(plan.merges[0]).toMatchObject({ keepRowId: "2", deleteRowIds: ["9"] });
  });

  // A shop's avatar row carries the shop's own id, so the two claims agree.
  it("points an avatar at the kept row and keeps an avatar row over a plain copy", () => {
    const plan = planImageDedupe([
      row("1", "a", { shopId: "s1" }),
      row("2", "a", { shopId: "s1", shopAvatarOf: ["s1"] }),
    ]);
    expect(plan.merges[0]).toMatchObject({ keepRowId: "2", deleteRowIds: ["1"], repoint: [] });
    const plan2 = planImageDedupe([
      row("1", "a", { shopId: "s1", productsId: "p1", productShopId: "s1" }),
      row("2", "a", { shopId: "s1", shopAvatarOf: ["s1"] }),
    ]);
    expect(plan2.merges[0].repoint).toEqual([{ model: "shops", id: "s1", toRowId: "1" }]);
  });

  it("reports a row whose own shop and avatar disagree instead of merging them", () => {
    const plan = planImageDedupe([
      row("1", "a", { shopId: "s1" }),
      row("2", "a", { shopId: "s1", shopAvatarOf: ["s2"] }),
    ]);
    expect(plan.merges).toEqual([]);
    expect(plan.conflicts).toMatchObject([{ reason: "different owners" }]);
  });

  it("copies the owner onto a kept row that has none", () => {
    const plan = planImageDedupe([row("1", "a"), row("2", "a", { userId: "u1" })]);
    expect(plan.merges[0]).toMatchObject({ keepRowId: "1", fill: { userId: "u1" } });
  });

  it("reports, and does not merge, a file under two shops", () => {
    const plan = planImageDedupe([row("1", "a", { shopId: "s1" }), row("2", "a", { shopId: "s2" })]);
    expect(plan.merges).toEqual([]);
    expect(plan.conflicts).toEqual([{ fileId: "a", reason: "different owners", rowIds: ["1", "2"] }]);
  });

  it("reports a file on two products of one shop", () => {
    const plan = planImageDedupe([
      row("1", "a", { productsId: "p1", productShopId: "s1" }),
      row("2", "a", { productsId: "p2", productShopId: "s1" }),
    ]);
    expect(plan.merges).toEqual([]);
    expect(plan.conflicts[0]).toMatchObject({ reason: "on different products" });
  });
});
