// The two `_id` columns of check-objectid-columns.mjs are acceptance-bearing, and the other fifteen
// are not. This file pins the mechanism rather than the database: the guard hands the rows whose
// own `_id` is not an ObjectId to the same baseline the migration uses, keyed by row id, one
// directionally - so an accepted row stays green and a second, unrecorded one reds by name.
//
// Why those two and not the fifteen: a string `userId`, `shopId`, `helpRequestId` or `orderId` is
// convertible, and a run that finds one must fail. A string `_id` cannot be repaired by an update at
// all, and one row of that shape is kept on purpose so the guard has a real instance to red against.
// Failing on it permanently is the rule that gets switched off within a week.
//
// Driven through the module's own CLI rather than imported: it is an ES module and the unit config
// requires CommonJS, so importing it here would test the transform rather than the comparison.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(__dirname, "../..");
const baselineFile = join(root, "scripts/objectid-unaddressable.baseline.json");
const shipped = JSON.parse(readFileSync(baselineFile, "utf8"));
const ACCEPTED = shipped.rows[0];

const compare = (rows: Array<{ rowId: string; label?: string; collection?: string }>) => {
  const dir = mkdtempSync(join(tmpdir(), "objectid-rows-"));
  const file = join(dir, "rows.json");
  writeFileSync(file, JSON.stringify(rows));
  const result = spawnSync(
    process.execPath,
    [join(root, "scripts/objectid-unaddressable-baseline.mjs"), "--rows", file],
    { encoding: "utf8" },
  );
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
};

const row = (rowId: string) => ({ rowId, label: "ORD-0000", collection: "orders" });

const SEVENTEEN = [
  "order_events.orderId",
  "order_cases.orderId",
  "orders.userId",
  "orders.shopId",
  "withdrawal_requests.shopId",
  "order_cases.userId",
  "order_cases.shopId",
  "order_cases.helpRequestId",
  "reviewReports.reviewId",
  "BlogComment.blogId",
  "BlogLike.blogId",
  "BlogCommentReport.commentId",
  "notifications.receiverId",
  "ledger_entries.orderId",
  "ledger_entries.shopId",
  "orders._id",
  "order_cases._id",
];

const table = (): Array<{ collection: string; column: string; acceptanceBearing: boolean }> => {
  const result = spawnSync(process.execPath, [join(root, "scripts/check-objectid-columns.mjs"), "--columns"], {
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
};

describe("the two _id columns and the acceptance baseline", () => {
  it("accepts the row the baseline records", () => {
    const result = compare([row(ACCEPTED.rowId)]);

    expect(result.status).toBe(0);
    expect(result.out).toContain("residue within the baseline");
  });

  it("does not fail on a database that has never seen the accepted row", () => {
    // This file describes the deployed database; a run against any other one has never seen the
    // row. It is printed so an empty database reads differently from a clean one, not failed.
    const result = compare([]);

    expect(result.status).toBe(0);
    expect(result.out).toContain("not seen in this database");
  });

  it("reds on a second unrecorded _id row, and names it", () => {
    // The property the entry's own reason states: it covers that row and not the shape. A second
    // unaddressable row is a defect this entry must not absorb.
    const result = compare([row(ACCEPTED.rowId), row("aaaaaaaabbbbbbbbcccccccc")]);

    expect(result.status).toBe(2);
    expect(result.out).toContain("aaaaaaaabbbbbbbbcccccccc");
    expect(result.out).toContain("residue: exit 2");
  });

  it("names the acceptance-bearing columns from the table itself, not from the shape of a test", () => {
    // The decision is a fact about the table, so this compares the whole of it: which seventeen
    // columns are there, and which two of them are accepted by row id. A predicate widened to
    // `column === "_id" || column.endsWith("Id")` keeps every substring the source case looks for
    // and softens all fifteen reference columns - their rows are not returned by `idRows`, whose match
    // is on the row's own `_id`, so `verdict` answers 0 for nothing and the plain failure is skipped.
    // Here that widening turns seventeen entries true and this case reds on the list.
    const columns = table();

    expect(columns.map((entry) => `${entry.collection}.${entry.column}`)).toEqual(SEVENTEEN);
    expect(columns.filter((entry) => entry.acceptanceBearing).map((entry) => `${entry.collection}.${entry.column}`)).toEqual([
      "orders._id",
      "order_cases._id",
    ]);
  });

  it("states the table's size and the schema's in its header, and both are the numbers it counts", () => {
    // The header is prose, and prose drifts: the count in it was unheld, so changing "Fourteen" to
    // "Nine" left every other case in this file green. This reads the word out of the guard's own
    // header and compares it to the table. It is not a restatement of the table - it is the one
    // claim the prose makes that a reader would check against `--columns`.
    //
    // The schema's figure drifted the other way, and this case was green over it: the header said 159
    // while the schema declared 162, because the regex pinned 159 instead of reading the schema. Both
    // numbers are held now - the word against the table, the figure against the schema itself, so a
    // header that stops counting what it names reds here instead of reading as current.
    const guard = readFileSync(join(root, "scripts/check-objectid-columns.mjs"), "utf8");
    const stated = /^\/\/ (\w+) of the schema's (\d+) `@db\.ObjectId`/m.exec(guard);
    const WORDS = [
      "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
      "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
      "nineteen", "twenty",
    ];
    const claimed = WORDS.indexOf(String(stated?.[1] ?? "").toLowerCase());
    // A number this cannot read is not a number this can hold, so it fails rather than passing on a
    // word it did not recognise.
    expect(claimed).toBeGreaterThan(0);
    expect(claimed).toBe(table().length);

    // Counted from the schema the guard reads, one `@db.ObjectId` per field line, rather than held as
    // a literal here: a literal is what let the header say 159 while the schema declared 162. The
    // count is lines matching the attribute, so a comment that mentions `@db.ObjectId` inflates it and
    // reds this case with no column moving - a false red, which is the safe direction, but a reader
    // meeting it should know it is possible before looking for a field that is not there.
    const schema = readFileSync(join(root, "prisma/schema.prisma"), "utf8");
    const declared = schema.split("\n").filter((line) => /@db\.ObjectId\b/.test(line)).length;
    expect(declared).toBeGreaterThan(claimed);
    expect(Number(stated?.[2])).toBe(declared);
  });

  it("reds on an entry the schema no longer declares, before measuring anything", () => {
    // The one check the table can make about itself. A listed column the schema stopped declaring is
    // a row nobody maintains, and a query cannot tell it from an empty collection - both answer with
    // nothing, and "no rows" is the pass this whole arm exists to withhold. So the schema is read
    // rather than inferred, and the run stops before the database.
    const dir = mkdtempSync(join(tmpdir(), "objectid-schema-"));
    const schema = join(dir, "schema.prisma");
    const real = readFileSync(join(root, "prisma/schema.prisma"), "utf8");
    const withoutHelpRequestId = real.replace(/^[ \t]*helpRequestId[ \t]+String[ \t]+@db\.ObjectId.*$/m, "");
    expect(withoutHelpRequestId).not.toBe(real);
    writeFileSync(schema, withoutHelpRequestId);

    const result = spawnSync(process.execPath, [join(root, "scripts/check-objectid-columns.mjs")], {
      encoding: "utf8",
      env: { ...process.env, OBJECTID_SCHEMA: schema },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("order_cases.helpRequestId");
    expect(result.stderr).toContain("Nothing was measured");
  });

  it("routes the two _id columns through that comparison, and the other fifteen around it", () => {
    // Read from the guard itself rather than restated: the fifteen reference columns must stay hard,
    // and the `_id` branch must be the one that consults the baseline. A guard whose `_id` handling
    // drifted back to a plain failure would leave the database cases green while the red window
    // returned.
    const guard = readFileSync(join(root, "scripts/check-objectid-columns.mjs"), "utf8");

    expect(guard).toContain("export const isAcceptanceBearing = (column) => column === \"_id\";");
    expect(guard).toContain("const acceptanceBearing = isAcceptanceBearing(column);");
    expect(guard).toContain("verdict({ rows: await idRows(collection, label), baseline: readBaseline() })");
    expect(guard).toContain("if (!acceptanceBearing) failed += 1;");
  });
});
