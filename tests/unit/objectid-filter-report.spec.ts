// The report's own cases. Each builds a small tree - a schema, a guard table and one source file -
// and runs the report against it, so a red here is the same walk CI would run rather than a
// description of it.
//
// The three cases that matter are the three noise shapes the report exists to avoid: a name shared
// by two models, `id` stored as `_id`, and a `where:` that is not a Prisma delegate at all.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.join(__dirname, "../../scripts/report-objectid-filters.mjs");

const SCHEMA = `
model orders {
  id     String @id @default(auto()) @map("_id") @db.ObjectId
  userId String @db.ObjectId
  shopId String @db.ObjectId
  shop   shops  @relation(fields: [shopId], references: [id])
  note   String
}

model cart_items {
  id     String @id @default(auto()) @map("_id") @db.ObjectId
  userId String @db.ObjectId
}

model shops {
  id     String @id @default(auto()) @map("_id") @db.ObjectId
  orders orders[]
}

model comments {
  id         String @id @default(auto()) @map("_id") @db.ObjectId
  commentId  String @db.ObjectId
  reporterId String @db.ObjectId

  @@unique([commentId, reporterId])
}
`;

const GUARD = `
const COLUMNS = [
  { collection: "orders", column: "_id", label: "note" },
];
`;

const run = (files: Record<string, string>) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "objectid-report-"));
  try {
    fs.mkdirSync(path.join(root, "prisma"), { recursive: true });
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(root, "prisma/schema.prisma"), SCHEMA);
    fs.writeFileSync(path.join(root, "scripts/check-objectid-columns.mjs"), GUARD);
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), body);
    }
    const stdout = execFileSync("node", [SCRIPT, "--root", root], { encoding: "utf8" });
    return { code: 0, stdout };
  } catch (error: any) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? "") };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const filterOn = (model: string, where: string) => `
export const find = (db: any, value: string) => db.${model}.findMany({ where: ${where} });
`;

describe("objectid filter report", () => {
  it("credits nothing at a site whose filter is on a relation, and says so", () => {
    // `where: { shop: { id: value } }` compiles onto `orders.shopId`. Reading the `id` inside it as
    // this model's `id` credited `orders._id` for a filter that never touches it, and missed
    // `orders.shopId` - wrong in both directions. The walk does not resolve `shop` to `shopId` (that
    // is a convention it cannot verify against the schema), so it refuses the site and names it.
    const { code, stdout } = run({
      "apps/shop-service/src/a.ts": filterOn("orders", "{ shop: { id: value } }"),
    });
    expect(code).toBe(0);
    expect(stdout).toContain("sites not credited");
    expect(stdout).toContain("`shop`");
    // Neither column, in either direction: the site is the only one in the tree, so nothing is
    // credited at all. (The guard's own `orders._id` entry still prints in the "shapes this walk
    // cannot read" list, which is the report being honest that it no longer sees that column - it is
    // not a credit.)
    expect(stdout).toContain("1 where: site(s)");
    expect(stdout).toContain("0 @db.ObjectId column(s) are filtered on");
  });

  it("credits nothing else at that site either, rather than crediting the fields around it", () => {
    // A site is one filter. Half-crediting it would report a column for a query whose other half the
    // walk could not read, which is the kind of number this report exists not to produce.
    const { code, stdout } = run({
      "apps/shop-service/src/a.ts": filterOn("orders", "{ shop: { id: value }, userId: value }"),
    });
    expect(code).toBe(0);
    expect(stdout).not.toContain("orders.userId");
    expect(stdout).toContain("`shop`");
    expect(stdout).toContain("0 @db.ObjectId column(s) are filtered on");
  });

  it("still credits a compound unique, so the refusal cannot become 'nothing nested counts'", () => {
    const { code, stdout } = run({
      "apps/shop-service/src/a.ts": filterOn(
        "comments",
        "{ commentId_reporterId: { commentId: a, reporterId: b } }",
      ),
    });
    expect(code).toBe(0);
    expect(stdout).toContain("comments.reporterId");
    expect(stdout).not.toContain("sites not credited");
  });

  it("lists an ObjectId column a where filters on and the guard does not carry", () => {
    const { code, stdout } = run({ "apps/shop-service/src/a.ts": filterOn("orders", "{ userId: value }") });
    expect(code).toBe(0);
    expect(stdout).toContain("orders.userId");
    expect(stdout).toContain("1 not");
  });

  it("does not credit a column to a model because another model shares its name", () => {
    // `cart_items.userId` is filtered on; `orders.userId` is not. A name-keyed matcher reports both,
    // which is the shape that turned 64 real columns into a reported 126.
    const { code, stdout } = run({ "apps/shop-service/src/a.ts": filterOn("cart_items", "{ userId: value }") });
    expect(code).toBe(0);
    expect(stdout).toContain("cart_items.userId");
    expect(stdout).not.toContain("orders.userId");
  });

  it("resolves id to the _id column, so a guarded _id counts as guarded rather than as a second name", () => {
    // The schema stores `id` in `_id`, and the guard's table names columns. Without the mapping the
    // report would look for `orders.id`, find it unguarded, and tell a reader the table misses a
    // column it already carries.
    const { code, stdout } = run({ "apps/shop-service/src/a.ts": filterOn("orders", "{ id: value }") });
    expect(code).toBe(0);
    expect(stdout).toContain("1 @db.ObjectId column(s) are filtered on, 1 of them guarded, 0 not");
  });

  it("ignores a where on something that is not a Prisma delegate", () => {
    const source = `
export const find = (rows: any[], value: string) => rows.filter((row) => row.where === value);
`;
    const { code, stdout } = run({ "apps/shop-service/src/a.ts": source });
    expect(code).toBe(0);
    expect(stdout).toContain("0 @db.ObjectId column(s) are filtered on");
  });

  it("counts a where only on a model the schema declares, so a same-shaped call on another name adds nothing", () => {
    // The third noise shape, in the shape it actually reaches the model check: `db.rows` and
    // `db.orders` are the same code with a different delegate name, and only `orders` is a model.
    const source = `
export const find = (db: any, value: string) => [
  db.rows.findMany({ where: { id: value } }),
  db.orders.findMany({ where: { id: value } }),
];
`;
    const { code, stdout } = run({ "apps/shop-service/src/a.ts": source });
    expect(code).toBe(0);
    expect(stdout).toContain("read 1 file(s) and 1 where: site(s)");
    expect(stdout).toContain("1 @db.ObjectId column(s) are filtered on, 1 of them guarded, 0 not");
  });

  it("does not read a field inside a call's arguments, which filters nothing", () => {
    // `orderEventKey({ kind, orderId, discriminator })` is a value the where passes to a helper, not a
    // field it selects on. Reading it credited `order_events.orderId` to a line that filters nothing.
    const source = `
export const find = (db: any, value: string) => db.orders.findMany({
  where: { note: orderEventKey({ kind: "x", userId: value }) },
});
`;
    const { code, stdout } = run({ "apps/shop-service/src/a.ts": source });
    expect(code).toBe(0);
    expect(stdout).toContain("0 @db.ObjectId column(s) are filtered on");
  });

  it("reads a field inside a compound key, which is a nested object that really does name columns", () => {
    // `where: { commentId_reporterId: { commentId, reporterId } }` is Prisma's compound unique, and it
    // does filter on both columns. Skipping every nested object would lose it - and skipping every
    // nested object is exactly the over-correction the relation refusal must not become.
    const source = `
export const find = (db: any, value: string) => db.orders.findMany({
  where: { commentId_userId: { commentId: value, userId: value } },
});
`;
    const { code, stdout } = run({ "apps/shop-service/src/a.ts": source });
    expect(code).toBe(0);
    expect(stdout).toContain("orders.userId");
  });

  it("refuses a run that read no source file, rather than reporting none", () => {
    const { code, stdout } = run({ "README.md": "nothing to read\n" });
    expect(code).toBe(2);
    expect(stdout).toContain("measured nothing");
  });
});
