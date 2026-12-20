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

describe("the string-ObjectId guard and the repair cover one table", () => {
  const guard = pairs(source("scripts/check-objectid-columns.mjs"));
  const repair = pairs(source("scripts/migrate-string-objectids.mjs"));

  it("reads a table out of each script, so an empty read cannot pass as agreement", () => {
    // Without this, a rename of the array or a change of the entry shape would make both sides
    // empty and the comparison below would pass on nothing.
    expect(guard.length).toBeGreaterThanOrEqual(9);
    expect(repair.length).toBeGreaterThanOrEqual(9);
  });

  it("covers the same columns, so the report never names a row the repair has not been told about", () => {
    expect(repair).toEqual(guard);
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
