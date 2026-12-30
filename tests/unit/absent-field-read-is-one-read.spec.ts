/**
 * @jest-environment node
 */
// One read of an absent field, in one place - and the other asks of the same field, recorded.
//
// `coupon-usage-reconcile.ts` and `stock-reservation.ts` each carried their own `counterIsAbsent`:
// the same raw ask of Mongo, because Prisma reads an absent `usedCount` or `reservedStock` as 0 and
// matches a filter on 0 against nothing. The coupon copy took its client as `prisma: any`, and the
// census that looks for untyped clients walks parameter NAMES - it reads `tx` - so it reported no
// other sites while the copy sat there typed `any`.
//
// The first version of this case looked for a DECLARATION NAME (`const counterIsAbsent =`, `const
// fieldIsAbsent =`) under `apps/`. A reviewer measured what that misses: a copy declared as a
// function, a copy under another name, and any copy under `packages/` - the natural home, since
// `packages/libs/mongo/` exists. Import both callers from a package copy and the case stayed green
// with two copies in the tree.
//
// So it no longer looks for a name. It looks for the ASK: a raw command whose filter names
// `reservedStock`, `usedCount` or the helper's own `[field]` as null, over `apps/` and `packages/`,
// with each `$runCommandRaw(...)` call's own text bracketed so a null filter elsewhere in the file
// does not count. Every such site is listed below with what it is, and the list is the record.
//
// What this covers, measured by a reviewer rather than assumed: a declaration in a `.ts`, `.tsx` or
// `.mts` file under `apps/` or `packages/`, calling `$runCommandRaw` directly, with the absent field
// written as `: null`. Three copies stay green: the same predicate written `{ $eq: null }`; a command
// built in a variable and handed to `$runCommandRaw(command)`; and a `.js` or `.mjs` file, which the
// walk does not enter. Reading those is a separate instrument change, filed as its own row, and this
// case does not claim them.
//
// What stays, and why each is not the read this cut removed:
//  - `raw-cursor.ts`, `find`, `[field]`: the one single-document read, `fieldIsAbsent`. Both callers
//    import it, and this is the copy the cut made.
//  - `stock-reconcile.ts`, `find`, `reservedStock`: the BATCHED variant, one `$in` over every
//    product with a Set back. One call per product would make the hourly run issue a raw call per
//    product forever, which its own comment says.
//  - `coupon-data.ts`, `aggregate`, `usedCount`: the same question asked as `$match` + `$count`
//    rather than as a find, in the coupon take path. A read of the same field in another command's
//    shape, and converting it is a change to coupon accounting rather than to this read.
//  - `coupon-data.ts` `update`, `coupon-usage-reconcile.ts` `update`, `stock-reservation.ts`
//    `update`: three compare-and-set conditions. They ask Mongo to match a document whose counter is
//    absent, but the write in the same command is the point and the filter has to sit inside it.
//
// So this cut removes one of the copies of the read, not every ask of the field. The other two reads
// and the three write-side conditions are named here, and a fourth ask cannot arrive without this
// case failing.
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");

const SKIP = new Set(["node_modules", "dist", ".next", "coverage", ".git"]);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP.has(entry.name)) continue;
      walk(full, out);
    } else if (/\.(ts|tsx|mts)$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");

/** The field a raw command's filter asks to be absent: a literal name, or the helper's own key. */
const NULL_FILTER = /(\[\s*field\s*\]|reservedStock|usedCount)\s*:\s*null/;
const COMMAND = /\b(find|count|aggregate|update)\s*:/;

type Ask = { file: string; command: string; field: string };

/**
 * Every raw command in the tree whose own text carries an absent-field filter.
 *
 * The call is bracketed rather than matched by regex across the file: a `usedCount: null` in a
 * comment, or in another call in the same file, is not this ask, and a scan that cannot tell them
 * apart would either miss a copy or report one that is not there.
 */
const asks = (): Ask[] => {
  const found: Ask[] = [];
  for (const file of [...walk(path.join(ROOT, "apps")), ...walk(path.join(ROOT, "packages"))]) {
    const source = fs.readFileSync(file, "utf8");
    let at = source.indexOf("$runCommandRaw(");
    while (at !== -1) {
      let end = at + "$runCommandRaw(".length;
      let depth = 1;
      while (end < source.length && depth > 0) {
        if (source[end] === "(") depth += 1;
        else if (source[end] === ")") depth -= 1;
        end += 1;
      }
      const call = source.slice(at, end);
      const filter = NULL_FILTER.exec(call);
      if (filter) {
        const command = COMMAND.exec(call);
        found.push({
          file: rel(file),
          command: command ? command[1] : "unreadable",
          field: filter[1].startsWith("[") ? "field" : filter[1],
        });
      }
      at = source.indexOf("$runCommandRaw(", end);
    }
  }
  return found;
};

/** The set as sorted "file command field" lines, so a diff reads as one line per ask. */
const askLines = () =>
  asks()
    .map((ask) => `${ask.file} ${ask.command} ${ask.field}`)
    .sort();

describe("the read that asks Mongo whether a field is absent", () => {
  it("is one single-document read, and every other ask of the field is one of these six", () => {
    expect(askLines()).toEqual([
      "apps/order-service/src/utils/coupon-data.ts aggregate usedCount",
      "apps/order-service/src/utils/coupon-data.ts update usedCount",
      "apps/order-service/src/utils/coupon-usage-reconcile.ts update usedCount",
      "apps/order-service/src/utils/raw-cursor.ts find field",
      "apps/order-service/src/utils/stock-reconcile.ts find reservedStock",
      "apps/order-service/src/utils/stock-reservation.ts update reservedStock",
    ]);
  });

  it("is declared once, and in the module that exists to hold the shared raw reads", () => {
    const declared = [...walk(path.join(ROOT, "apps")), ...walk(path.join(ROOT, "packages"))]
      .filter((file) =>
        /\bconst\s+(counterIsAbsent|fieldIsAbsent)\s*=/.test(fs.readFileSync(file, "utf8")),
      )
      .map(rel);
    expect(declared).toEqual(["apps/order-service/src/utils/raw-cursor.ts"]);
  });

  it("is imported by both of the callers that used to carry a copy", () => {
    for (const file of [
      "apps/order-service/src/utils/coupon-usage-reconcile.ts",
      "apps/order-service/src/utils/stock-reservation.ts",
    ]) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      expect(source).toMatch(/import \{[^}]*fieldIsAbsent[^}]*\} from "\.\/raw-cursor";/);
    }
  });

  it("names the absent field it is asked about, so the two callers cannot drift onto one field", () => {
    const source = fs.readFileSync(
      path.join(ROOT, "apps/order-service/src/utils/raw-cursor.ts"),
      "utf8",
    );
    expect(source).toContain('field: "reservedStock" | "usedCount"');
    expect(source).toContain('collection: "products" | "discount_codes"');
  });
});
