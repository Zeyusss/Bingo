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
// rather than trusting it:
//   - a name assembled at runtime ("access" + "_token"), a computed or
//     interpolated name, and a name inside a regex literal;
//   - a name that is not the first thing inside a string, because the matcher
//     anchors on the opening quote: `"a=1; admin_access_token=abc"` does not
//     hit. That anchor is what keeps a deliberately renamed cookie
//     ("seller_access_token_renamed") out, and it is the accepted price;
//   - comments are stripped before matching, so a quoted name in a comment is
//     not a hit - documenting a rename must not fail the guard. The stripping
//     is a small scanner, not a parser: a template literal containing a `${...}`
//     with a comment inside it is read as string content.
//
// **Scope, and why it stops there.** Production source only: apps, packages,
// scripts, tools, and root-level code files. Specs are deliberately out of
// scope - `tests/unit/admin-socket-auth.spec.ts` and the e2e flows build cookie
// headers with `admin_access_token=` on purpose, because they assert the
// deployed cookie name and importing the map would make them pass even if the
// map's value changed. `tests/e2e/flows.mjs` is a plain .mjs script and cannot
// import the TypeScript map at all. A top-level directory that is neither
// scanned nor listed as unscanned fails this spec, so a new `workers/` or
// `services/` is a decision someone makes rather than a hole nobody sees.
import fs from "fs";
import path from "path";

import { ACCESS_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";

const ROOT = path.resolve(__dirname, "../..");
// The map itself. Nothing else may spell a name: a reader imports it.
const ALLOWED = ["packages/libs/auth/cookie-options.ts"];
// Where a hand-written name becomes production behaviour.
const SCANNED = ["apps", "packages", "scripts", "tools"];
// Top-level directories that hold no production reader. Listed so that a new
// one is a visible decision, not a silent gap.
const UNSCANNED = ["docs", "prisma", "tests", "node_modules"];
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

// Blank out comments, keeping every other character - and every newline - where
// it was, so a reported line number still points at the line the reader wrote.
// A name in a comment is documentation; a name in code is a reader.
const stripComments = (text: string): string => {
  type State = "code" | "line" | "block" | "single" | "double" | "template";
  let state: State = "code";
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (state === "code") {
      if (char === "/" && next === "/") {
        state = "line";
        out += "  ";
        index += 2;
        continue;
      }
      if (char === "/" && next === "*") {
        state = "block";
        out += "  ";
        index += 2;
        continue;
      }
      if (char === "'" || char === '"' || char === "`") {
        state = char === "'" ? "single" : char === '"' ? "double" : "template";
      }
      out += char;
      index += 1;
      continue;
    }
    if (state === "line") {
      if (char === "\n") {
        state = "code";
        out += char;
      } else {
        out += char === "\t" ? "\t" : " ";
      }
      index += 1;
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        state = "code";
        out += "  ";
        index += 2;
        continue;
      }
      out += char === "\n" ? "\n" : " ";
      index += 1;
      continue;
    }
    // Inside a string: escapes keep their length, and the closing quote ends it.
    if (char === "\\") {
      out += char + (next ?? "");
      index += 2;
      continue;
    }
    if (
      (state === "single" && char === "'") ||
      (state === "double" && char === '"') ||
      (state === "template" && char === "`")
    ) {
      state = "code";
    }
    out += char;
    index += 1;
  }
  return out;
};

// A quoted name, and the name used as a prefix inside a string - which is how a
// reader builds a cookie header by hand (`"admin_access_token=" + token`). The
// trailing check keeps a deliberately-renamed cookie out of it.
const matcher = (name: string) => new RegExp(`["'\`]${name}(?![A-Za-z0-9_])`);

/** Every hand-spelled name in a piece of source, as `line: name`. */
export const hitsInText = (text: string): string[] => {
  const hits: string[] = [];
  stripComments(text)
    .split("\n")
    .forEach((line, index) => {
      for (const name of NAMES) {
        if (matcher(name).test(line)) hits.push(`${index + 1} ${name}`);
      }
    });
  return hits;
};

const unreadable: string[] = [];

const walk = (dir: string, files: string[] = []): string[] => {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // A directory the scan cannot read would shrink it silently, which is the
    // failure this guard exists to prevent. Recorded, and asserted empty.
    unreadable.push(path.relative(ROOT, dir));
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

const rootFiles = () =>
  fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && EXTENSIONS.has(path.extname(entry.name)))
    .map((entry) => path.join(ROOT, entry.name));

const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");
const hitsFor = (file: string) =>
  hitsInText(fs.readFileSync(file, "utf8")).map((hit) => `${relative(file)}:${hit}`);

describe("row 275: the access cookie names live in one place", () => {
  const files = [...SCANNED.flatMap((dir) => walk(path.join(ROOT, dir))), ...rootFiles()];

  it("finds the tree to scan, so a green run is not a scan of nothing", () => {
    // A guard that quietly scans nothing passes forever. Each root has to
    // yield files, the map has to be among them, and nothing may be unreadable.
    for (const dir of SCANNED) {
      expect(walk(path.join(ROOT, dir)).length).toBeGreaterThan(0);
    }
    expect(rootFiles().length).toBeGreaterThan(0);
    expect(unreadable).toEqual([]);
    expect(files.length).toBeGreaterThan(200);
    expect(files.map(relative)).toContain("packages/libs/auth/cookie-options.ts");
    expect(Object.keys(ACCESS_COOKIE_BY_ROLE)).toEqual(["user", "seller", "admin"]);
  });

  it("accounts for every top-level directory, so a new one cannot slip past", () => {
    // `files.length > 200` only proves the tree is big. This is the part that
    // fails when someone adds workers/ or services/ and nobody decides whether
    // it is production source.
    const topLevel = fs
      .readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();

    const unaccounted = topLevel.filter(
      (name) => !SCANNED.includes(name) && !UNSCANNED.includes(name),
    );
    expect(unaccounted).toEqual([]);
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
    // Not hits: a renamed cookie is a different cookie, and the documented
    // limits above are pinned here so they are decisions rather than surprises.
    expect(hitsInText('jar["seller_access_token_renamed"] = sign();')).toEqual([]);
    expect(hitsInText('const c = "a=1; admin_access_token=abc";')).toEqual([]);
  });

  it("does not fail on a name a comment quotes", () => {
    // Documenting a rename must not turn the guard red and push the next person
    // toward a second ALLOWED entry.
    expect(hitsInText('// the old "admin_access_token" literal')).toEqual([]);
    expect(hitsInText('/* was "seller_access_token" before row 275 */')).toEqual([]);
    expect(
      hitsInText('const c = "admin_access_token=" + t; // not "seller_access_token"'),
    ).toEqual(["1 admin_access_token"]);
  });

  it("has no access cookie name typed out anywhere it is not allowed", () => {
    const offenders = files
      .filter((file) => !ALLOWED.includes(relative(file)))
      .flatMap(hitsFor);

    expect(offenders).toEqual([]);
  });
});
