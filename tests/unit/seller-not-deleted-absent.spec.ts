// The four seller reads and the two admin lists all filter a required
// isDeleted, and they spelled the clause by hand at six sites. This file pins
// the one definition they share and the wiring that keeps them on it.
//
// What these tests do NOT prove, and must not be read as proving: that a row
// written before the column existed is visible again. It is not. Measured
// against one raw collection holding a row with isDeleted:false, a row with the
// field absent and a row with true:
//
//   Mongo  { isDeleted: { $ne: true } }        -> 2  (false and absent)
//   Prisma where { isDeleted: { not: true } }  -> 1  (only the row with false)
//   Prisma where { NOT: { isDeleted: true } }  -> 1  (only the row with false)
//   Prisma where { isDeleted: null }           -> refused, "Argument isDeleted
//                                                 is missing"
//
// So on this client a required Boolean has no filter that matches an absent
// field: `{ not: true }` is not `$ne` once Prisma compiles it, and the two-arm
// OR that works for an optional column is refused here. The clause below is the
// shared definition, not an absent-field fix. Those rows need a one-time
// backfill that sets the field where it is absent, and that has not been run. A
// shape assertion cannot see the difference, which is why this note is at the
// top of the file instead of a green test at the bottom.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  publicSellerClause,
  publicShopAndClause,
  topShopWhere,
} from "../../apps/product-service/src/utils/shop-visibility-filters";
import {
  shopsToProcessWhere,
  verifiedSellerWhere,
} from "../../apps/seller-service/src/utils/shop-filters";

const sellerArmOf = (clauses: any[]): any => {
  const found = clauses.find((clause) => clause && clause.sellers);
  expect(found).toBeDefined();
  return found.sellers.is;
};

describe("the shared seller clause", () => {
  it("is verified, not blocked and not deleted, in one object", () => {
    expect(publicSellerClause().sellers.is).toEqual({
      isVerified: true,
      isBlocked: false,
      isDeleted: { not: true },
    });
  });
});

describe("home.ts: the top-seller strip", () => {
  it("builds its seller arm from the shared clause, and keeps the id bound", () => {
    const where = topShopWhere(["shop-1"]);
    expect(sellerArmOf(where.AND)).toEqual(publicSellerClause().sellers.is);
    expect(where.id).toEqual({ in: ["shop-1"] });
  });
});

describe("listings.ts: the shop listing", () => {
  it("builds its seller arm from the shared clause", () => {
    expect(sellerArmOf(publicShopAndClause())).toEqual(
      publicSellerClause().sellers.is,
    );
  });
});

describe("shop.ts: the storefront read", () => {
  it("builds its seller arm from the shared clause", () => {
    expect(verifiedSellerWhere().sellers.is).toEqual(
      publicSellerClause().sellers.is,
    );
  });
});

describe("shop-deletion.job.ts: the purge", () => {
  const now = new Date("2026-12-06T10:00:00Z");

  it("asks for a not-deleted seller and keeps the date bound", () => {
    const where = shopsToProcessWhere(now);
    expect(where.sellers.isDeleted).toEqual({ not: true });
    expect(where.deletedAt).toEqual({ not: null, lte: now });
  });
});

// The builders above are only worth having if the four reads use them. A read
// that goes back to writing the clause inline would leave these tests green
// while the site it covers hid a legacy seller again, so the wiring is pinned
// What this scan cannot see, so nobody trusts it further than it goes:
//  - it only looks inside a literal `sellers: { ... }` object. Both admin lists
//    are a bare `where` handed to prisma.sellers/users.findMany, and neither was
//    found by this scan; they were found by reading the code, and their cases
//    live in admin-list-legacy.spec.ts.
//  - a clause built in a variable and spread in, `sellers: { is: eq }`, passes.
//  - stripComments cuts at `//` when it is not preceded by `:`, so a line that
//    holds a URL before a violation hides the rest of that line.
// too. Naming the four files left a seventh free to spell the clause again and
// stay green, so this scans the whole source tree, and it matches braces rather
// than a regex so a nested object before isDeleted cannot hide the equality.
describe("no file outside the shared module spells the seller clause", () => {
  const root = join(__dirname, "..", "..");
  const SHARED = "packages/libs/mongo/unset.ts";

  const stripComments = (text: string) =>
    text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

  const balancedObject = (text: string, openBrace: number): string | null => {
    let depth = 0;
    for (let i = openBrace; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) return text.slice(openBrace, i + 1);
      }
    }
    return null;
  };

  // True when the text spells `sellers: { ... isDeleted: false ... }`, however
  // deep the isDeleted sits inside that object.
  const spellsSellerEquality = (raw: string) => {
    const text = stripComments(raw);
    const sellerKey = /\bsellers:\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = sellerKey.exec(text))) {
      const open = text.indexOf("{", match.index);
      const literal = balancedObject(text, open);
      if (literal && /isDeleted:\s*false/.test(literal)) return true;
    }
    return false;
  };

  const sourceFiles = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name) && !/\.spec\.tsx?$/.test(entry.name)) {
          out.push(path);
        }
      }
    };
    walk("apps");
    walk("packages");
    return out;
  };

  it("sees the equality through a nested object before it", () => {
    expect(
      spellsSellerEquality(
        "const w = { sellers: { is: { isVerified: true, meta: { a: 1 }, isDeleted: false } } };",
      ),
    ).toBe(true);
    expect(
      spellsSellerEquality(
        "const w = { sellers: { is: { isVerified: true, isDeleted: { not: true } } } };",
      ),
    ).toBe(false);
    // a comment saying the words is not a filter
    expect(
      spellsSellerEquality("// sellers: { is: { isDeleted: false } }\nconst w = {};"),
    ).toBe(false);
  });

  it("finds no seller equality in any file in apps or packages", () => {
    const offenders = sourceFiles().filter((file) =>
      spellsSellerEquality(readFileSync(join(root, file), "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("finds the seller's arms written by hand only in the shared module", () => {
    const offenders = sourceFiles()
      .filter((file) => file !== SHARED)
      .filter((file) =>
        /isBlocked:\s*false/.test(
          stripComments(readFileSync(join(root, file), "utf8")),
        ),
      );
    expect(offenders).toEqual([]);
  });

  it("still has each of the four reads calling its builder", () => {
    const wiring: Array<[string, string]> = [
      ["apps/product-service/src/controllers/product/home.ts", "topShopWhere(topShopIds)"],
      ["apps/product-service/src/controllers/product/listings.ts", "publicShopAndClause()"],
      ["apps/seller-service/src/controllers/seller/shop.ts", "verifiedSellerWhere()"],
      ["apps/seller-service/src/jobs/shop-deletion.job.ts", "shopsToProcessWhere(now)"],
    ];
    for (const [file, call] of wiring) {
      expect(readFileSync(join(root, file), "utf8")).toContain(call);
    }
  });
});
