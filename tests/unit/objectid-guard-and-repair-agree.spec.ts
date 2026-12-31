// The guard that reports string ObjectIds and the script that repairs them must cover the same
// columns.
//
// They did not. `check-objectid-columns.mjs` was widened to nine columns on 20 December (the
// case's other references and the two collections' own `_id`), and `migrate-string-objectids.mjs`
// still walked the four it started with - so the guard could report a row in a column the repair
// could not touch, and the person reading the report had no way to know which half was missing.
//
// That is a drift no other case can see: the guard's own spec pins its membership by name, the
// migration's integration cases seed two of the columns, and neither reads the other file. So this
// reads both sources and compares the tables. It is a text comparison because both are scripts
// that build a PrismaClient at import time, and the question is membership rather than behaviour.
import { readFileSync } from "fs";
import { join } from "path";

const ROOT = join(__dirname, "../..");
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");

// The table entries in both files are written as `{ collection: "x", column: "y", ... }`, one per
// line, inside a `const COLUMNS = [` array. Reading them by shape rather than by line number is
// what lets the tables grow without this case needing an edit.
const pairs = (text: string): string[] =>
  [...text.matchAll(/\{\s*collection:\s*"([^"]+)",\s*column:\s*"([^"]+)"/g)]
    .map((match) => `${match[1]}.${match[2]}`)
    .sort();

// The entries with the field that decides whether the repair can touch the row. `owner` exists on
// the repair's side only - the guard's table is collection/column/label - so comparing the pairs
// above alone leaves the one field that matters uncomparable, and a tenth entry added with a null
// owner to both tables would stay green while the run threw: `ownerExists` builds its skip
// sentence with `owner.slice(0, -1)`, so a null there is a TypeError, not a report.
const entries = (text: string) =>
  [...text.matchAll(/\{\s*collection:\s*"([^"]+)",\s*column:\s*"([^"]+)"([^}]*)\}/g)].map(
    (match) => {
      const rest = match[3] ?? "";
      const owner = rest.match(/owner:\s*(null|"([^"]+)")/);
      return {
        key: `${match[1]}.${match[2]}`,
        // null when the entry writes `owner: null`, the collection name when it names one, and
        // undefined when the entry says nothing about an owner at all.
        owner: owner ? (owner[1] === "null" ? null : owner[2]) : undefined,
      };
    },
  );

// The only entries that may carry no owner, named rather than counted: a row whose own `_id` is a
// string cannot be addressed as an ObjectId, so the repair lists it and never converts it. Anything
// else without an owner is a crash waiting for the first row it finds.
const OWNERLESS = ["orders._id", "order_cases._id"];

// The seven the guard reports and the repair deliberately does not convert, named rather than left as
// the difference between two lists. "The report names a row the repair will not fix" is a situation
// somebody meets at three in the morning, and it should be a declared set with its reason beside it
// rather than a gap a reader has to reconstruct. None of them is on a refusal path - a string there
// costs a comment list, a like, a report that is already filed or one user's notification list - so
// converting one on live data is a person's call rather than a step before a deploy. The register
// says the same thing in both entries, and the case below holds it to that.
const NOT_REPAIRED = [
  "BlogComment.blogId",
  "BlogCommentReport.commentId",
  "BlogLike.blogId",
  "ledger_entries.orderId",
  "ledger_entries.shopId",
  "notifications.receiverId",
  "reviewReports.reviewId",
  "withdrawal_requests.shopId",
];

describe("the string-ObjectId guard and the repair cover one table", () => {
  const guard = pairs(source("scripts/check-objectid-columns.mjs"));
  const repair = pairs(source("scripts/migrate-string-objectids.mjs"));

  it("reads a table out of each script, so an empty read cannot pass as agreement", () => {
    // Without this, a rename of the array or a change of the entry shape would make both sides
    // empty and the comparison below would pass on nothing.
    expect(guard.length).toBeGreaterThanOrEqual(9);
    expect(repair.length).toBeGreaterThanOrEqual(9);
  });

  it("names every column the guard reports and the repair does not convert, rather than differing quietly", () => {
    // The report is allowed to name a row the repair will not fix. What it is not allowed to do is
    // leave that to a reader diffing two lists: the exemption is declared above, so a column that
    // leaves the repair has to be added there and a column that joins the guard without joining
    // either side reds here.
    const exempt = [...guard].filter((key) => !repair.includes(key)).sort();
    expect(exempt).toEqual([...NOT_REPAIRED].sort());
    // Nothing may sit in the exemption that the guard does not report, or the set becomes a place to
    // park a column nobody checks.
    expect(NOT_REPAIRED.filter((key) => !guard.includes(key))).toEqual([]);
    expect([...repair, ...NOT_REPAIRED].sort()).toEqual([...guard].sort());
  });

  it("gives every exempt column a reason in the register, so it cannot join the set silently", () => {
    // A declared set is only declared if the declaration is written down where a person looks. Both
    // entries name every exempt column and say the repair does not convert it; another column added
    // to NOT_REPAIRED without that sentence reds here rather than becoming a hole with a name.
    const manifest = JSON.parse(source("scripts/guard-manifest.json"));
    const checkCovers = String(manifest.scripts?.["check-objectid-columns.mjs"]?.covers ?? "");
    const repairCovers = String(manifest.scripts?.["migrate-string-objectids.mjs"]?.covers ?? "");
    for (const key of NOT_REPAIRED) {
      expect(repairCovers).toContain(key);
      expect(checkCovers).toContain(key);
    }
    expect(repairCovers).toMatch(/does not touch them/);
  });

  it("gives every repair entry the owner it needs, and only the two _id columns none", () => {
    const repairEntries = entries(source("scripts/migrate-string-objectids.mjs"));

    expect(repairEntries.length).toBe(repair.length);
    // Every entry says something about its owner: an absent field is the shape that reads as
    // "null" to a person and as `undefined` to `owner.slice(0, -1)`.
    expect(repairEntries.filter((entry) => entry.owner === undefined)).toEqual([]);
    // The two that carry none are the ones that can never reach the lookup, and they are named
    // rather than counted so a third cannot slip in quietly.
    expect(repairEntries.filter((entry) => entry.owner === null).map((entry) => entry.key).sort()).toEqual(
      [...OWNERLESS].sort(),
    );
    // The rest name a collection, which is what `ownerExists` reads.
    for (const entry of repairEntries.filter((row) => row.owner !== null)) {
      expect(typeof entry.owner).toBe("string");
      expect(entry.owner).not.toBe("");
    }
  });

  it("still covers the columns the order and case reads filter on", () => {
    // Named rather than only compared: two files that both dropped a column would agree with each
    // other. These are the ones the row was opened for, and the case's own references are what the
    // 20 December widening added.
    for (const column of [
      "order_events.orderId",
      "order_cases.orderId",
      "orders.userId",
      "orders.shopId",
      "order_cases.userId",
      "order_cases.shopId",
      "order_cases.helpRequestId",
      "orders._id",
      "order_cases._id",
    ]) {
      expect(guard).toContain(column);
    }
  });
});
