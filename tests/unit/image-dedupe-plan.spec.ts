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

  it("keeps the oldest row when nothing is attached", () => {
    const plan = planImageDedupe([row("9", "a", { shopId: "s1" }), row("2", "a", { shopId: "s1" })]);
    expect(plan.merges[0]).toMatchObject({ keepRowId: "2", deleteRowIds: ["9"] });
  });

  it("points an avatar at the kept row and keeps an avatar row over a plain copy", () => {
    const plan = planImageDedupe([
      row("1", "a", { shopId: "s1" }),
      row("2", "a", { shopId: "s1", shopAvatarOf: ["shopX"] }),
    ]);
    expect(plan.merges[0]).toMatchObject({ keepRowId: "2", deleteRowIds: ["1"], repoint: [] });
    const plan2 = planImageDedupe([
      row("1", "a", { shopId: "s1", productsId: "p1", productShopId: "s1" }),
      row("2", "a", { shopId: "s1", shopAvatarOf: ["shopX"] }),
    ]);
    expect(plan2.merges[0].repoint).toEqual([{ model: "shops", id: "shopX", toRowId: "1" }]);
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
