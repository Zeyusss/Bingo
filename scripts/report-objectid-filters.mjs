#!/usr/bin/env node
// Which `@db.ObjectId` columns a `where:` filters on that scripts/check-objectid-columns.mjs does not
// guard - a count and a list, never a pass or a fail.
//
// Why this exists and why it is not a guard. The guard's table is fourteen chosen columns and it says
// so; what was missing was a map of the rest. A derivation written once outside the repo reported 126
// further columns, but that number was an upper bound: it matched the column's NAME anywhere in the
// tree, and names are shared - `userId` is an ObjectId column on twenty models, `shopId` on eighteen,
// `orderId` on ten - so a filter on `orders.userId` counted as a filter on `cart_items.userId` too.
// Keyed on the collection instead, the population is 64 of those 126. The rest was noise.
//
// It is a report rather than a gate because it cannot know which of those 64 should be guarded. That
// is a classification per column, on evidence, and a script that failed a build over its own lower
// bound would be the defect this family is about, one level out: a check that cannot see its
// population and reports green over it. So this prints what it found and exits 0.
//
// Two instruments, on purpose. The hand table stays the guard - it covers the shapes a scan cannot
// see, and eight of its own fourteen columns do not appear in this walk at all, because their filters
// are built into a variable and passed by shorthand (`where,`) rather than written as a literal. This
// audits the table; it does not replace it.
//
// What it reads, and what it therefore cannot see:
//   - a `where:` written as an object literal on a Prisma model delegate -
//     `<db>.<model>.<operation>({ where: { ... } })`, where `<model>` is a model the schema declares.
//     That is the whole population.
//   - NOT a `where` built into a variable and passed by name. That is the direction in which this
//     under-counts, and it is why the count is a lower bound rather than a fact about the tree.
//   - NOT a `where` on something that is not a model delegate, and not one whose delegate names
//     something the schema does not declare: `db.rows.findMany({ where: { id: value } })` beside
//     `db.orders.findMany({ where: { id: value } })` is one site, on `orders`. Requiring the
//     delegate to resolve to a declared model is how the third noise shape is excluded.
//   - NOT a field that arrives inside a call's arguments. `orderEventKey({ kind, orderId,
//     discriminator })` is a value this `where` passes somewhere, not a field it filters on, and
//     reading it credited `order_events.orderId` to a line in `order-refund-record.ts` that filters
//     nothing. A call's arguments are skipped.
//   - A KNOWN LIMITATION, and the one shape this walk would get wrong: an object literal nested under
//     the `where` is read as fields of the same model. That is right for a compound unique
//     (`commentId_reporterId: { commentId, reporterId }`) and for the objects inside `AND`/`OR`/`NOT`,
//     which are the reason it is read at all. It is wrong for a relation filter: `where: { shop: { id:
//     x } }` compiles onto `orders.shopId`, so reading `id` there credits `orders._id` and misses
//     `orders.shopId`. No site in this tree has that shape - the only nested literal that is not
//     `AND`/`OR`/`NOT` is `commentId_reporterId` - so no count here is wrong today; a future one would
//     be, in both directions.
//   - NOT a field that arrives through a spread or a shorthand: `{ where: { ...filter } }` and
//     `{ where, }` name no property in the source, so neither is read.
//
// The three noise shapes a name-keyed matcher produces, and how each is handled here:
//   1. a shared reference name (`userId`, `shopId`, `orderId`, `sellerId`, `productId`): handled by
//      keying on the model the delegate names, so a filter on another model's `userId` is not this
//      model's column.
//   2. `id`, which every model has: handled by resolving the schema's field to the column it is
//      stored in - `id` with `@map("_id")` is the `_id` column - so it is compared with the guard's
//      `_id` entries rather than with a name forty models share.
//   3. a `where:` that is not a Prisma delegate, or whose delegate names something the schema does
//      not declare: handled by requiring `<db>.<model>.<operation>` with a model the schema knows.
//
// Usage: node scripts/report-objectid-filters.mjs [--root <dir>] [--json]
// Exit: 0 with a report; 2 when it read nothing - no schema, or no source file - because a report
// over an empty walk would say "none" and be believed.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
  const at = args.indexOf(flag);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const ROOT = path.resolve(argOf("--root", path.join(new URL(".", import.meta.url).pathname, "..")));
const AS_JSON = args.includes("--json");

// The guard's own table, read from the guard rather than copied: a second copy of the list is a
// second thing to keep in step, and this report exists because copies drift.
const GUARD = (() => {
  const file = path.join(ROOT, "scripts/check-objectid-columns.mjs");
  if (!fs.existsSync(file)) return new Set();
  const pairs = new Set();
  for (const match of fs.readFileSync(file, "utf8").matchAll(/collection:\s*"([^"]+)",\s*column:\s*"([^"]+)"/g)) pairs.add(`${match[1]}.${match[2]}`);
  return pairs;
})();

const schemaPath = path.join(ROOT, "prisma/schema.prisma");
if (!fs.existsSync(schemaPath)) {
  console.log("report-objectid-filters: measured nothing - no prisma/schema.prisma under " + ROOT);
  process.exit(2);
}

// model -> the @db.ObjectId fields it declares, and the column each is stored in.
const models = new Map();
let current = null;
for (const raw of fs.readFileSync(schemaPath, "utf8").split("\n")) {
  const line = raw.trim();
  const open = /^model\s+(\w+)\s*\{/.exec(line);
  if (open) {
    current = { fields: new Map() };
    models.set(open[1], current);
    continue;
  }
  if (!current) continue;
  if (line === "}") {
    current = null;
    continue;
  }
  const field = /^(\w+)\s+[\w[\]]+\s*(.*)$/.exec(line);
  if (!field || !/@db\.ObjectId/.test(field[2])) continue;
  const stored = /@map\("([^"]+)"\)/.exec(field[2]);
  current.fields.set(field[1], stored ? stored[1] : field[1]);
}

const delegateOf = (name) => name.charAt(0).toLowerCase() + name.slice(1);
const delegateToModel = new Map();
for (const name of models.keys()) {
  delegateToModel.set(name, name);
  delegateToModel.set(delegateOf(name), name);
}

const OPERATIONS = new Set([
  "findMany", "findFirst", "findUnique", "findFirstOrThrow", "findUniqueOrThrow",
  "updateMany", "updateOne", "deleteMany", "deleteOne", "count", "aggregate", "groupBy",
  "upsert", "create", "createMany",
]);

const sourceFiles = () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", "build", ".next", ".turbo", "coverage"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(full);
    }
  };
  for (const dir of ["apps", "packages"]) {
    const full = path.join(ROOT, dir);
    if (fs.existsSync(full)) walk(full);
  }
  return files.sort();
};

const files = sourceFiles();
if (files.length === 0) {
  console.log("report-objectid-filters: measured nothing - no source file under apps/ or packages/ in " + ROOT);
  process.exit(2);
}

// Every property name this `where` selects on: the names in the object literal itself, and the names
// in the object literals nested under it - a compound unique (`commentId_reporterId: { commentId,
// reporterId }`) and the objects inside `AND`/`OR`/`NOT`. A relation filter is the shape this gets
// wrong: `where: { shop: { id: x } }` names the foreign key on this model, so reading `id` there
// credits `orders._id` and misses `orders.shopId`. No site in this tree has that shape. A call's
// arguments are not read: `orderEventKey({ kind, orderId, discriminator })` is a value this where
// passes somewhere, not a field it filters on, and that is the shape that credited
// `order_events.orderId` to `order-refund-record.ts`. A spread or a shorthand names no property in
// the source, and that is the under-count this file states rather than works around.
const whereFields = (node) => {
  const names = [];
  const visit = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) return;
    if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))) names.push(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return names;
};

const found = new Map();
let sites = 0;

for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes("where")) continue;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const operation = node.expression.name.text;
      const target = node.expression.expression;
      if (OPERATIONS.has(operation) && ts.isPropertyAccessExpression(target)) {
        const model = delegateToModel.get(target.name.text);
        const argument = node.arguments[0];
        if (model && argument && ts.isObjectLiteralExpression(argument)) {
          const where = argument.properties.find((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "where");
          if (where && ts.isObjectLiteralExpression(where.initializer)) {
            sites += 1;
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            for (const field of whereFields(where.initializer)) {
              const stored = models.get(model).fields.get(field);
              if (!stored) continue;
              const key = `${model}.${stored}`;
              const entry = found.get(key) ?? { sites: [] };
              entry.sites.push(`${path.relative(ROOT, file)}:${line}`);
              found.set(key, entry);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const rows = [...found.entries()]
  .map(([key, entry]) => ({ key, covered: GUARD.has(key), sites: entry.sites }))
  .sort((a, b) => a.key.localeCompare(b.key));

const unguarded = rows.filter((row) => !row.covered);
const guarded = rows.filter((row) => row.covered);

if (AS_JSON) {
  console.log(JSON.stringify({
    filesRead: files.length,
    whereSites: sites,
    filteredColumns: rows.length,
    guarded: guarded.map((r) => r.key),
    unguarded: unguarded.map((r) => ({ column: r.key, first: r.sites[0], sites: r.sites.length })),
    guardTable: [...GUARD].sort(),
  }, null, 2));
  process.exit(0);
}

console.log(
  `report-objectid-filters: read ${files.length} file(s) and ${sites} where: site(s); ` +
    `${rows.length} @db.ObjectId column(s) are filtered on, ${guarded.length} of them guarded, ` +
    `${unguarded.length} not.`,
);
console.log(
  "  a lower bound: a where built into a variable and passed by shorthand is not a literal, so it is not " +
    "seen here - which is why the hand table stays the guard and this audits it.",
);
if (unguarded.length) {
  console.log("\nunguarded columns, with the first site that filters on each:");
  for (const row of unguarded) console.log(`  ${row.key}\t${row.sites[0]}${row.sites.length > 1 ? ` (+${row.sites.length - 1} more)` : ""}`);
}
const missing = [...GUARD].filter((key) => !rows.some((row) => row.key === key));
if (missing.length) {
  console.log("\nin the guard's table and not seen filtering here - the shapes this walk cannot read:");
  for (const key of missing.sort()) console.log(`  ${key}`);
}
