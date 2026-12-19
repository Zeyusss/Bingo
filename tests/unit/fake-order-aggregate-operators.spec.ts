// The double that drives the seller analytics specs, held to the rule that makes it usable: a filter
// it cannot evaluate throws, and the filters it can evaluate mean what the driver means by them.
//
// Neither was true. `gte` and `lt` were absent, and an absent operator fell through to
// `doc[key] === expected` - false for every row - so a range selected nothing and a case using it
// passed without looking at the row it was about. And the first fix denied only the operator names
// it happened to know, which missed `some`, `every`, `none` and `search` and missed a top-level
// `AND` or `NOT` entirely: those keys skip the field branch and land on equality.
import { matchesFilter } from "./support/fake-order-aggregate";

describe("the fake aggregate's filter", () => {
  it("answers not: null as 'holds a value': a value passes, an explicit null and an absent field do not", () => {
    const where = { refundUnattributedAt: { not: null } };
    expect(matchesFilter({ refundUnattributedAt: new Date("2026-12-13T09:00:00Z") }, where)).toBe(true);
    expect(matchesFilter({ refundUnattributedAt: null }, where)).toBe(false);
    expect(matchesFilter({}, where)).toBe(false);
  });

  it("compares a range against the column, and a column that is not there matches nothing", () => {
    const cutoff = new Date("2026-12-01T00:00:00Z");
    const before = { createdAt: new Date("2026-11-01T00:00:00Z") };
    const after = { createdAt: new Date("2026-12-10T00:00:00Z") };

    expect(matchesFilter(before, { createdAt: { lt: cutoff } })).toBe(true);
    expect(matchesFilter(after, { createdAt: { lt: cutoff } })).toBe(false);
    expect(matchesFilter(after, { createdAt: { gte: cutoff } })).toBe(true);
    expect(matchesFilter(before, { createdAt: { gte: cutoff } })).toBe(false);
    // The driver's rule: a missing column cannot satisfy a comparison. Treating absent as zero made
    // `{ missing: { gte: 0 } }` match every document that never had the field.
    expect(matchesFilter({}, { missing: { gte: 0 } })).toBe(false);
    expect(matchesFilter({}, { missing: { lt: 999 } })).toBe(false);
  });

  it("matches a list with in and notIn, unwrapping the id documents a where-clause carries", () => {
    expect(matchesFilter({ status: "Paid" }, { status: { in: ["Paid", "Cancelled"] } })).toBe(true);
    expect(matchesFilter({ status: "Draft" }, { status: { in: ["Paid"] } })).toBe(false);
    expect(matchesFilter({ status: "Draft" }, { status: { notIn: ["Paid"] } })).toBe(true);
    expect(matchesFilter({ status: "Paid" }, { status: { equals: "Paid" } })).toBe(true);
    // An id list is written as `{ $oid }` documents; the row carries the plain string.
    expect(matchesFilter({ shopId: "shop-1" }, { shopId: { in: [{ $oid: "shop-1" }] } })).toBe(true);
    expect(matchesFilter({ shopId: "shop-1" }, { shopId: { notIn: [{ $oid: "shop-1" }] } })).toBe(false);
  });

  it("evaluates AND and NOT rather than answering them as equality", () => {
    const doc = { status: "Paid", total: 100 };
    expect(matchesFilter(doc, { AND: [{ status: "Paid" }, { total: { gte: 50 } }] })).toBe(true);
    expect(matchesFilter(doc, { AND: [{ status: "Paid" }, { total: { gte: 500 } }] })).toBe(false);
    expect(matchesFilter(doc, { NOT: { status: "Draft" } })).toBe(true);
    expect(matchesFilter(doc, { NOT: { status: "Paid" } })).toBe(false);
  });

  // Default-deny, and these are the shapes a list of names missed: the first three are Prisma
  // operators, the last is what a key this double has never heard of looks like.
  it("throws on any operator it does not implement, rather than selecting nothing", () => {
    expect(() => matchesFilter({ a: [1] }, { a: { some: 1 } })).toThrow(/some/);
    expect(() => matchesFilter({ a: [1] }, { a: { every: 1 } })).toThrow(/every/);
    expect(() => matchesFilter({ a: [1] }, { a: { none: 1 } })).toThrow(/none/);
    expect(() => matchesFilter({ s: "x" }, { s: { search: "hello" } })).toThrow(/search/);
  });
});
