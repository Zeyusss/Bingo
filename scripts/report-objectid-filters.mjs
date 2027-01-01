#!/usr/bin/env node
// Which `@db.ObjectId` columns a `where:` filters on that scripts/check-objectid-columns.mjs does not
// guard - a count and a list, never a pass or a fail.
//
// Why this exists and why it is not a guard. The guard's table is seventeen chosen columns and it says
// so; what was missing was a map of the rest. A derivation written once outside the repo reported 126
// further columns, but that number was an upper bound: it matched the column's NAME anywhere in the
// tree, and names are shared - `userId` is an ObjectId column on twenty models, `shopId` on eighteen,
// `orderId` on ten - so a filter on `orders.userId` counted as a filter on `cart_items.userId` too.
// Keyed on the collection instead, the population is what the run below prints: 64 of those 126 when
// this was written, and the tool's own output rather than this sentence is the fact - a column added
// to the schema or a filter removed from the tree moves it, and a header that restated it would be
// wrong the next time either happened.
//
// It is a report rather than a gate because it cannot know which of the columns it prints should be
// guarded. That
// is a classification per column, on evidence, and a script that failed a build over its own lower
// bound would be the defect this family is about, one level out: a check that cannot see its
// population and reports green over it. So this prints what it found and exits 0.
//
// Two instruments, on purpose. The hand table stays the guard - it covers the shapes a scan cannot
// see, and ten of its own seventeen columns do not appear in this walk at all, because their filters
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
//   - NOT a field under a relation filter, and not the site it sits on. An object literal nested under
//     the `where` is read as fields of the same model, which is right for a compound unique
//     (`commentId_reporterId: { commentId, reporterId }`) and for the objects inside `AND`/`OR`/`NOT`,
//     and wrong for a relation: `where: { shop: { id: x } }` compiles onto `orders.shopId`, so reading
//     `id` there credited `orders._id` and missed `orders.shopId`. The walk no longer resolves a
//     relation to its foreign key - that is a convention guess it cannot verify against the schema -
//     it stops at the relation and reports the site as uncredited, in both directions, so the site is
//     a question somebody answers rather than a column nobody named being credited quietly.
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

// model -> the @db.ObjectId fields it declares, and the column each is stored in; and, separately,
// the fields that are relations rather than columns.
//
// The relation set is what makes a relation filter refusable. A filter on `shop: { id: x }` compiles
// onto this model's `shopId`, and reading the `id` inside it as this model's `id` credits `_id` for a
// filter that never touches it. The walk cannot resolve `shop` to `shopId` - that is a convention
// guess it has no way to verify - so it refuses instead, which fails closed and makes the site
// visible rather than crediting a column nobody named.
const schemaText = fs.readFileSync(schemaPath, "utf8");
const modelNames = new Set([...schemaText.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]));
const models = new Map();
let current = null;
for (const raw of schemaText.split("\n")) {
  const line = raw.trim();
  const open = /^model\s+(\w+)\s*\{/.exec(line);
  if (open) {
    current = { fields: new Map(), relations: new Set() };
    models.set(open[1], current);
    continue;
  }
  if (!current) continue;
  if (line === "}") {
    current = null;
    continue;
  }
  const field = /^(\w+)\s+([\w[\]]+)\s*(.*)$/.exec(line);
  if (!field) continue;
  // A field whose type is another model is a relation, whatever its name. `Shop[]` is the list form.
  const type = field[2].replace(/\[\]$/, "");
  if (modelNames.has(type)) {
    current.relations.add(field[1]);
    continue;
  }
  if (!/@db\.ObjectId/.test(field[3])) continue;
  const stored = /@map\("([^"]+)"\)/.exec(field[3]);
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
// reporterId }`) and the objects inside `AND`/`OR`/`NOT`.
//
// A relation is where this stops. `where: { shop: { id: x } }` compiles onto `orders.shopId`, and the
// object under `shop` names columns of another model, so reading the `id` inside it as this model's
// `id` is wrong in both directions. The schema parse records which fields are relations, the walk
// refuses to descend into one, and the site is credited with nothing and reported with the relation
// it filtered on - nothing is resolved from `shop` to `shopId`, because that is a convention this
// cannot verify against the schema. That is the rule the function below implements, and it is stated
// once in the header and once here rather than only in the header.
//
// A call's arguments are not read: `orderEventKey({ kind, orderId, discriminator })` is a value this
// where passes somewhere, not a field it filters on, and that is the shape that credited
// `order_events.orderId` to `order-refund-record.ts`. A spread or a shorthand names no property in
// the source, and that is the under-count this file states rather than works around.
const whereFields = (node, model) => {
  const names = [];
  const relations = [];
  const relationsOf = models.get(model)?.relations ?? new Set();
  const visit = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) return;
    if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))) {
      // A relation field is where this walk stops. Its object names columns of ANOTHER model, and the
      // foreign key it compiles onto is not the field name written here - so the whole site is
      // reported as uncredited rather than credited with a column nobody named.
      if (relationsOf.has(n.name.text)) {
        relations.push(n.name.text);
        return;
      }
      names.push(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return { names, relations };
};

const found = new Map();
const uncredited = [];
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
            const read = whereFields(where.initializer, model);
            if (read.relations.length) {
              // Nothing from this site is credited, in either direction: the filter is on a relation,
              // so which column it lands on is a question the walk cannot answer from the source.
              uncredited.push({
                site: `${path.relative(ROOT, file)}:${line}`,
                model,
                relations: [...new Set(read.relations)].sort(),
              });
              ts.forEachChild(node, visit);
              return;
            }
            for (const field of read.names) {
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
    uncreditedSites: uncredited,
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
if (uncredited.length) {
  console.log("\nsites not credited, because the filter is on a relation rather than on a column of the model:");
  for (const site of uncredited) {
    console.log(
      `  ${site.site}\t${site.model}: the where filters on ${site.relations.map((r) => `\`${r}\``).join(", ")}, ` +
        "which is a relation - its object names columns of another model, and the foreign key it compiles onto " +
        "is not the field name written there, so this site credits nothing rather than crediting the wrong column.",
    );
  }
}
if (unguarded.length) {
  console.log("\nunguarded columns, with the first site that filters on each:");
  for (const row of unguarded) console.log(`  ${row.key}\t${row.sites[0]}${row.sites.length > 1 ? ` (+${row.sites.length - 1} more)` : ""}`);
}
const missing = [...GUARD].filter((key) => !rows.some((row) => row.key === key));
if (missing.length) {
  console.log("\nin the guard's table and not seen filtering here - the shapes this walk cannot read:");
  for (const key of missing.sort()) console.log(`  ${key}`);
}
