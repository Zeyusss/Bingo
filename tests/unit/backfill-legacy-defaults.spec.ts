import { readFileSync } from "fs";
import { join } from "path";
import { PUBLIC_REVIEW_WHERE } from "../../packages/libs/reviews/moderation";

const script = readFileSync(join(__dirname, "../../scripts/backfill-legacy-defaults.mjs"), "utf8");

// The script is raw Mongo, so the real behavior is checked against a real mongod in
// tests/e2e/flows.mjs. These pin the parts that must not drift.
describe("backfill-legacy-defaults script", () => {
  it("targets exactly the three legacy fields, with the real collection names", () => {
    expect(script).toContain('{ collection: "productReviews", field: "hidden", value: false }');
    expect(script).toContain('{ collection: "shopReviws", field: "hidden", value: false }');
    expect(script).toContain('{ collection: "discount_codes", field: "usedCount", value: 0 }');
  });

  it("backfills orders.isDeleted only on rows with no deletedAt either", () => {
    // A row that carries deletedAt but lacks isDeleted must not be set to false:
    // that would put a deleted order back into the admin list.
    expect(script).toContain(
      '{ collection: "orders", field: "isDeleted", value: false, also: { deletedAt: null } }',
    );
  });

  it("is a dry run unless --apply is passed, and only matches absent or null", () => {
    expect(script).toContain('process.argv.includes("--apply")');
    expect(script).toContain("if (apply && found.n > 0)");
    expect(script).toContain("{ [field]: null, ...(also ?? {}) }");
    expect(script).toContain("multi: true");
  });

  it("keeps the public review filter, absent rows included", () => {
    // A review written before the column existed has no `hidden` field, and on
    // Mongo `not: true` alone does not match it: the isSet arm is what keeps
    // those rows visible.
    expect(PUBLIC_REVIEW_WHERE).toEqual({ OR: [{ hidden: { not: true } }, { hidden: { isSet: false } }] });
  });
});
