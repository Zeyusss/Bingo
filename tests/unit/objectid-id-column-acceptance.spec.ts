// The two `_id` columns of check-objectid-columns.mjs are acceptance-bearing, and the other seven
// are not. This file pins the mechanism rather than the database: the guard hands the rows whose
// own `_id` is not an ObjectId to the same baseline the migration uses, keyed by row id, one
// directionally - so an accepted row stays green and a second, unrecorded one reds by name.
//
// Why those two and not the seven: a string `userId`, `shopId`, `helpRequestId` or `orderId` is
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

const NINE = [
  "order_events.orderId",
  "order_cases.orderId",
  "orders.userId",
  "orders.shopId",
  "order_cases.userId",
  "order_cases.shopId",
  "order_cases.helpRequestId",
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
    // The decision is a fact about the table, so this compares the whole of it: which nine columns
    // are there, and which two of them are accepted by row id. A predicate widened to
    // `column === "_id" || column.endsWith("Id")` keeps every substring the source case looks for
    // and softens all seven reference columns - their rows are not returned by `idRows`, whose match
    // is on the row's own `_id`, so `verdict` answers 0 for nothing and the plain failure is skipped.
    // Here that widening turns seven entries true and this case reds on the list.
    const columns = table();

    expect(columns.map((entry) => `${entry.collection}.${entry.column}`)).toEqual(NINE);
    expect(columns.filter((entry) => entry.acceptanceBearing).map((entry) => `${entry.collection}.${entry.column}`)).toEqual([
      "orders._id",
      "order_cases._id",
    ]);
  });

  it("routes the two _id columns through that comparison, and the other seven around it", () => {
    // Read from the guard itself rather than restated: the seven reference columns must stay hard,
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
