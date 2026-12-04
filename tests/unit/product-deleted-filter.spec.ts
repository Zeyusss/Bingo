import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { notDeletedOptional, withProductNotDeleted } from "../../packages/libs/mongo/unset";

const root = join(__dirname, "../..");

// products.isDeleted (and shops.isDeleted) is optional on Mongo, so older rows
// have it absent. Prisma matches neither `isDeleted: false`, `{ not: true }`
// nor `NOT: { isDeleted: true }` against an absent field (checked on Prisma
// 6.13 against a real mongod). Only the two-arm OR matches false and absent and
// drops true. unset("isDeleted") is the wrong helper: it misses plain false.
describe("notDeletedOptional and withProductNotDeleted", () => {
  it("is the two-arm OR", () => {
    expect(notDeletedOptional).toEqual({
      OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }],
    });
  });

  it("keeps the where's own keys, including an OR, and adds the clause to AND", () => {
    const where = { status: "Active", OR: [{ a: 1 }, { b: 2 }] };
    expect(withProductNotDeleted(where)).toEqual({
      status: "Active",
      OR: [{ a: 1 }, { b: 2 }],
      AND: [notDeletedOptional],
    });
  });

  it("keeps an existing AND, array or single object", () => {
    expect(withProductNotDeleted({ AND: [{ x: 1 }] }).AND).toEqual([notDeletedOptional, { x: 1 }]);
    expect(withProductNotDeleted({ AND: { x: 1 } }).AND).toEqual([notDeletedOptional, { x: 1 }]);
  });

  it("takes no where, and never puts an undefined in the AND array", () => {
    expect(withProductNotDeleted()).toEqual({ AND: [notDeletedOptional] });
    expect(withProductNotDeleted(undefined).AND).not.toContain(undefined);
  });
});

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (name === "node_modules") return [];
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });

// Every prisma.products / prisma.shops read-or-bulk-write call, with its
// argument text up to the matching paren, must not filter isDeleted with a
// plain false or { not: true }.
describe("no products where filters isDeleted the old way", () => {
  const calls = /\b(?:prisma|db|tx)\.products\.(findMany|findFirst|count|updateMany|aggregate|groupBy)\(/g;
  const offenders: string[] = [];
  for (const file of walk(join(root, "apps"))) {
    if (!file.includes("/src/")) continue;
    const src = readFileSync(file, "utf8");
    let m: RegExpExecArray | null;
    calls.lastIndex = 0;
    while ((m = calls.exec(src))) {
      let depth = 1;
      let i = m.index + m[0].length;
      while (i < src.length && depth > 0) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")") depth--;
        i++;
      }
      // a data: { isDeleted: false } write is a write, not a filter
      const body = src.slice(m.index, i).replace(/data:\s*\{[^}]*\}/g, "");
      // A where built elsewhere is checked where it is built, below.
      if (/isDeleted:\s*(false|\{\s*not:\s*true\s*\})/.test(body) && !/sellers|users|orders/.test(body.split("where")[0] ?? "")) {
        offenders.push(`${file.replace(root + "/", "")}:${src.slice(0, m.index).split("\n").length}`);
      }
    }
  }
  it("(products calls)", () => expect(offenders).toEqual([]));

  it("(products where objects built in a variable)", () => {
    const bad: string[] = [];
    for (const file of walk(join(root, "apps"))) {
      if (!file.includes("/src/")) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        if (/(filters|baseFilter|baseQuery|whereClause|filterConditions)\b.*=\s*\{/.test(line)) {
          const next = readFileSync(file, "utf8").split("\n").slice(i, i + 4).join("\n");
          if (/isDeleted:\s*(false|\{\s*not:\s*true\s*\})/.test(next) && /product|listing|search|home|events|catalog/i.test(file)) {
            bad.push(`${file.replace(root + "/", "")}:${i + 1}`);
          }
        }
      });
    }
    expect(bad).toEqual([]);
  });
});
