import { readFileSync } from "fs";
import { join } from "path";

const script = readFileSync(join(__dirname, "../../scripts/backfill-product-counters.mjs"), "utf8");

// The script is raw Mongo, so the real behavior is checked against a real mongod
// in tests/e2e/flows.mjs (the stale-snapshot fixture). These pin the parts that
// must not drift.
describe("backfill-product-counters script", () => {
  it("merges only the counter, never the snapshot it read", () => {
    // A whole-document merge puts every field of the pre-write snapshot back over
    // anything edited in between: a price, a stock change, a sale.
    expect(script).toContain("{ $project: { reservedStock: 1 } }");
    expect(script).toContain("export const counterMergeStages = [...recompute, ...counterWriteStages];");
    expect(script).not.toContain('whenMatched: "replace"');
  });

  it("sums reservations in state held, and only those", () => {
    expect(script).toContain('{ $eq: ["$state", "held"] }');
    expect(script).not.toContain('$eq: ["$state", "released"]');
  });

  it("counts what it wrote after writing it, not before", () => {
    expect(script).toContain('const stillAbsent = await prisma.$runCommandRaw({ count: "products", query: absent });');
    expect(script).toContain("${reservedCount.n - stillAbsent.n}");
  });

  it("is a dry run unless --apply is passed, and only matches absent or null", () => {
    expect(script).toContain('process.argv.includes("--apply")');
    expect(script).toContain('{ $or: [{ reservedStock: null }, { reservedStock: { $exists: false } }] }');
    expect(script).toContain('{ $or: [{ totalSales: null }, { totalSales: { $exists: false } }] }');
  });

  it("still runs when executed, and stays importable for the fixture", () => {
    expect(script).toContain("import.meta.url === pathToFileURL(process.argv[1]).href");
    expect(script).toContain("export const recompute");
  });
});
