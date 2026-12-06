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
    // discount_codes is not a constant: writing 0 to a code that has already
    // been redeemed hands its whole quota back. It is counted per row instead.
    expect(script).toContain('console.log("\\ndiscount_codes.usedCount");');
    expect(script).toContain('query: { couponCode: code }');
    expect(script).toContain("HELD: usage above the limit, needs a decision");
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

  it("chooses one default address per account instead of writing a constant", () => {
    // An account with several addresses and no default must not be left with
    // none: the most recently created address becomes the default and the rest
    // are written false, with the ids printed.
    expect(script).toContain('console.log("\\naddress.isDefault");');
    expect(script).toContain('{ $group: { _id: "$userId", ids: { $push: "$_id" }, newest: { $first: "$_id" } } }');
    expect(script).toContain("most recently created");
  });

  it("keeps the public review filter, absent rows included", () => {
    // A review written before the column existed has no `hidden` field, and on
    // Mongo `not: true` alone does not match it: the isSet arm is what keeps
    // those rows visible.
    expect(PUBLIC_REVIEW_WHERE).toEqual({ OR: [{ hidden: { not: true } }, { hidden: { isSet: false } }] });
  });
});
