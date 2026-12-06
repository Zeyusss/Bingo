// Row 275's guard: no access cookie name is spelled by hand in production code.
//
// The socket was fixed by reading every name from the map, and the row was
// closed as a naming bug - but two other readers still had the names typed out,
// so the next rename would have left them reading a cookie nobody sets. A fix
// that only repairs today's readers invites the next one, so this walks the
// source tree and fails on an access-cookie name anywhere it is not allowed to
// be.
//
// The allowed list is written out rather than inferred: one file defines the
// names, and a second allowance should be a visible edit in review rather than
// a rule that quietly grows to fit.
//
// **What this guard does not see**, written down so the next person extends it
// rather than trusting it: a name assembled at runtime ("access" + "_token"), a
// computed or interpolated name (`${prefix}_token`), and a name inside a regex
// literal. It matches the name as text, which is what a reader who types it
// produces.
//
// **Scope, and why it stops there.** Production source only: apps, packages and
// scripts. Specs are deliberately out of scope - `tests/unit/admin-socket-auth.spec.ts`
// and the e2e flows build cookie headers with `admin_access_token=` on purpose,
// because they assert the deployed cookie name and importing the map would make
// them pass even if the map's value changed. `tests/e2e/flows.mjs` is a plain
// .mjs script and cannot import the TypeScript map at all. Comments are allowed
// too: two of them name a cookie to explain the history this guard exists to
// stop repeating, and a comment is not a reader.
import fs from "fs";
import path from "path";

import { ACCESS_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";

const ROOT = path.resolve(__dirname, "../..");
// The map itself. Nothing else may spell a name: a reader imports it.
const ALLOWED = ["packages/libs/auth/cookie-options.ts"];
// Where a hand-written name becomes production behaviour.
const SCANNED = ["apps", "packages", "scripts"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nx",
  "coverage",
  ".git",
  "tmp",
]);
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const NAMES: string[] = Object.values(ACCESS_COOKIE_BY_ROLE);

// A quoted name, and the name used as a prefix inside a string - which is how a
// reader builds a cookie header by hand (`"admin_access_token=" + token`), and
// the shape the first version of this guard missed because it required the
// closing quote immediately after the name. The trailing check keeps a
// deliberately-renamed cookie (`"seller_access_token_renamed"`) out of it.
const matcher = (name: string) =>
  new RegExp(`["'\`]${name}(?![A-Za-z0-9_])`, "g");

/** Every hand-spelled name in a piece of source, as `line: name`. */
export const hitsInText = (text: string): string[] => {
  const hits: string[] = [];
  text.split("\n").forEach((line, index) => {
    for (const name of NAMES) {
      const pattern = matcher(name);
      pattern.lastIndex = 0;
      if (pattern.test(line)) hits.push(`${index + 1} ${name}`);
    }
  });
  return hits;
};

const walk = (dir: string, files: string[] = []): string[] => {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, files);
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
};

const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");
const hitsFor = (file: string) =>
  hitsInText(fs.readFileSync(file, "utf8")).map((hit) => `${relative(file)}:${hit}`);

describe("row 275: the access cookie names live in one place", () => {
  const files = SCANNED.flatMap((dir) => walk(path.join(ROOT, dir)));

  it("finds the tree to scan, so a green run is not a scan of nothing", () => {
    // The failure this guards against is a guard that quietly scans nothing:
    // a wrong root, a new build directory, an extension nobody listed.
    expect(files.length).toBeGreaterThan(200);
    expect(files.map(relative)).toContain("packages/libs/auth/cookie-options.ts");
    expect(Object.keys(ACCESS_COOKIE_BY_ROLE)).toEqual(["user", "seller", "admin"]);
  });

  it("reads the map's own names, so the scan is looking for the real strings", () => {
    // If the map were reformatted so the literals no longer appeared, every
    // other assertion here would pass while catching nothing.
    expect(hitsFor(path.join(ROOT, "packages/libs/auth/cookie-options.ts"))).toHaveLength(3);
  });

  it("catches the shapes a hand-written reader actually takes", () => {
    // The first version of this guard required the closing quote right after the
    // name, so `"admin_access_token=" + token` - the way a reader builds a
    // cookie header by hand - went straight through it.
    expect(hitsInText('const c = "admin_access_token=" + token;')).toEqual([
      "1 admin_access_token",
    ]);
    expect(hitsInText("const c = `access_token=${token}`;")).toEqual(["1 access_token"]);
    expect(hitsInText("const c = 'seller_access_token';")).toEqual(["1 seller_access_token"]);
    // Not a hit: a renamed cookie is a different cookie, and a comment that
    // names one is explaining history rather than reading a cookie.
    expect(hitsInText('jar["seller_access_token_renamed"] = sign();')).toEqual([]);
    expect(hitsInText("// the admin_access_token fallback used to be unreachable")).toEqual([]);
  });

  it("has no access cookie name typed out anywhere it is not allowed", () => {
    const offenders = files
      .filter((file) => !ALLOWED.includes(relative(file)))
      .flatMap(hitsFor);

    expect(offenders).toEqual([]);
  });
});
