// Row 275's guard: no access cookie name is spelled by hand outside the map.
//
// The socket was fixed by reading every name from the map, and the row was
// closed as a naming bug - but two other readers still had the names typed out,
// so the next rename would have left them reading a cookie nobody sets. A fix
// that only repairs today's readers invites the next one, so this walks the
// source tree and fails on a quoted access-cookie name anywhere it is not
// allowed to be.
//
// The allowed list is written out rather than inferred: one file defines the
// names, and a second allowance should be a visible edit in review rather than
// a rule that quietly grows to fit.
import fs from "fs";
import path from "path";

import { ACCESS_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";

const ROOT = path.resolve(__dirname, "../..");
// The map itself. Nothing else may spell a name: a reader imports it.
const ALLOWED = ["packages/libs/auth/cookie-options.ts"];
// Where hand-written names can actually become behaviour.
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

// Quoted only: two comments name a cookie on purpose, to explain the history
// this guard exists to stop repeating, and a comment is not behaviour. A name
// becomes a reader when it is a string in code.
const quotedName = (name: string) => new RegExp(`(["'\`])${name}\\1`, "g");

const hitsFor = (file: string) => {
  const text = fs.readFileSync(file, "utf8");
  const hits: string[] = [];
  for (const name of Object.values(ACCESS_COOKIE_BY_ROLE)) {
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      quotedName(name).lastIndex = 0;
      if (quotedName(name).test(line)) hits.push(`${file}:${index + 1} ${name}`);
    });
  }
  return hits;
};

const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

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
    const mapHits = hitsFor(path.join(ROOT, "packages/libs/auth/cookie-options.ts"));
    expect(mapHits).toHaveLength(3);
  });

  it("has no access cookie name typed out anywhere it is not allowed", () => {
    const offenders = files
      .filter((file) => !ALLOWED.includes(relative(file)))
      .flatMap(hitsFor);

    expect(offenders).toEqual([]);
  });
});
