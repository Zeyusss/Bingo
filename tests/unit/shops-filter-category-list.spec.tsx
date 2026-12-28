// Two lists that agree today are two lists that can disagree tomorrow.
//
// The shops filter carried its own copy of the category list, byte-identical to the shared one in
// `packages/libs/validation/categories.ts`, and so did the seller's shop-creation form. Nothing kept
// either in step: a category added to one appears in that screen and not the other, and a category
// added to the shops copy alone reaches the filter as a slug the product service passes through
// unchanged while products store the display name - so the filter matches nothing and the page comes
// back empty. That is the failure the mobile drawer shipped with before its own guard existed.
//
// The copies are gone and the readers point at the shared list. This file is the guard the shops side
// never had.
//
// WHAT THIS FILE PINS, in four parts, because a reader who takes the scan for the whole of it would
// not know the other three are held: the two deleted copy paths stay absent; the three readers import
// the shared module rather than a local list; the sidebar's prop stays typed rather than `any[]`; and
// no file in `apps/`, `packages/` or `scripts/` carries a second copy of the labels. The scan is the
// fourth and the one that scales; the other three are the state it was built to keep.
//
// WHAT THE SCAN COVERS, stated because the first version of this scan claimed more than it did: every
// file under `apps/`, `packages/` and `scripts/` whose extension is one a module can be written in -
// `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs` - and inside those, the canonical labels in ANY quoting
// context. It matches the label rather than the entry shape, so a copy written with single quotes, a
// copy written as a bare string array with no `label:` key, and a copy written in a `.js` helper are
// all seen.
//
// WHAT IT CANNOT SEE, all three named rather than discovered: a label assembled at runtime from parts;
// a label that differs by a word or an apostrophe; and a list SPLIT ACROSS FILES, because the count is
// per file - three labels in one file and three in another is under the threshold in both and stays
// green. The threshold is what keeps the noise out of the signal, and it is also the reason a split
// copy is invisible.
import fs from "fs";
import path from "path";
import { CATEGORY_OPTIONS } from "@packages/libs/validation/categories";

const ROOT = path.join(__dirname, "..", "..");
const SHARED = "packages/libs/validation/categories.ts";

/** Comments blanked to spaces, so a comment naming a label does not read as a list. */
const maskComments = (source: string): string => {
  const out = source.split("");
  let i = 0;
  while (i < source.length) {
    if (source[i] === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") { out[i] = " "; i += 1; }
    } else if (source[i] === "/" && source[i + 1] === "*") {
      out[i] = " "; out[i + 1] = " "; i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] !== "\n") out[i] = " ";
        i += 1;
      }
      if (i < source.length) { out[i] = " "; out[i + 1] = " "; i += 2; }
    } else i += 1;
  }
  return out.join("");
};

const LABELS = CATEGORY_OPTIONS.map((option) => option.label);

/**
 * How many canonical labels a source carries, in any quoting context.
 *
 * The label itself is the signal, not `label: "..."`: the first version of this scan keyed on the
 * entry shape and was blind to single quotes, to a bare string array, and to a file whose extension
 * the walk did not take.
 */
const labelsCarried = (source: string): number => {
  const masked = maskComments(source);
  return LABELS.filter((label) => masked.includes(label)).length;
};

/** A file holding a handful is a mapping; a file holding most of them is a second list. */
const SECOND_COPY_THRESHOLD = 5;

/** The extensions a module can be written in - the first version took only `.ts`/`.tsx`. */
const SCANNED = /\.(ts|tsx|js|jsx|mjs)$/;
const isScanned = (file: string): boolean =>
  SCANNED.test(file) && !/\.(spec|test)\.(ts|tsx|js|jsx|mjs)$/.test(file);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (isScanned(entry.name)) out.push(full);
  }
  return out;
};

/**
 * The files the scan reads: both app trees, `packages/`, and `scripts/`.
 *
 * One composition rather than three spreads at the call site, so the case that says "`scripts/` is
 * walked" asserts the list the scan actually reads. Written as three spreads inside `scanFiles()`,
 * it asserted `walk()` handed `scripts/` and nothing tied the scan to it: deleting the third spread
 * left every case in this file green.
 *
 * Memoised because two cases ask it: the walk reads every scanned file under three trees - 37s cold
 * here, under a second once the page cache is warm - and paying that twice in one file is a cost
 * with no assertion behind it.
 */
let scanCache: string[] | null = null;
const scanFiles = (): string[] => (scanCache ??= [
  ...walk(path.join(ROOT, "apps")),
  ...walk(path.join(ROOT, "packages")),
  ...walk(path.join(ROOT, "scripts")),
]);

/**
 * Files that carry several canonical labels and are not a second copy of this list.
 *
 * Declared by path with the reason, rather than by widening the threshold: a threshold high enough to
 * ignore this file would also ignore a real copy of eight entries. The case below counts each one and
 * expects it to still reach the threshold, so the day the file stops carrying a second list the
 * exemption reds and someone removes it - the difference between a list that documents a decision and
 * one that notices when the decision expires.
 */
const ALLOWED: { file: string; why: string }[] = [
  {
    file: "apps/api-gateway/src/libs/initializeSiteConfig.ts",
    why: "A site-config seed written before the shared list existed. It carries eight of the twenty-five labels, and its taxonomy has drifted: it says \"Bath & Beauty\" and \"Wedding\" where the shared list says \"Beauty & Personal Care\" and \"Weddings & Parties\", and it lacks most of the rest. That is a fourth, divergent list rather than a copy of this one, so pointing it here is a decision about the seed and not a mechanical swap. It has its own row.",
  },
];

describe("the scanner", () => {
  it("counts a declared list, and one named in a comment is not a list", () => {
    const list = `export const c = [\n${LABELS.slice(0, 6).map((l) => `  { value: "x", label: "${l}" },`).join("\n")}\n];`;
    expect(labelsCarried(list)).toBe(6);
    const commented = `// ${LABELS.slice(0, 6).map((l) => `{ value: "x", label: "${l}" }`).join(" ")}\nexport const c = [];`;
    expect(labelsCarried(commented)).toBe(0);
  });

  it("sees the shapes the first version was blind to", () => {
    // Single quotes - which is how `create-shop.tsx` is written throughout, so a copy added to that
    // file in its own style was invisible.
    const singleQuoted = LABELS.slice(0, 6).map((l) => `{ value: 'x', label: '${l}' }`).join(", ");
    expect(labelsCarried(`const c = [${singleQuoted}];`)).toBe(6);
    // A bare string array, no `label:` key at all.
    const bare = LABELS.slice(0, 6).map((l) => `"${l}"`).join(", ");
    expect(labelsCarried(`export const c = [${bare}];`)).toBe(6);
    // Template literals.
    const templated = LABELS.slice(0, 6).map((l) => `\`${l}\``).join(", ");
    expect(labelsCarried(`export const c = [${templated}];`)).toBe(6);
  });

  it("does not mistake a list of other options for the categories", () => {
    const sort = `[{ value: "relevance", label: "Most Relevant" }, { value: "newest", label: "Newest First" }]`;
    expect(labelsCarried(sort)).toBe(0);
  });

  it("keeps a four-label mapping under the threshold, which is the point of the threshold", () => {
    // Four of the twenty-five is a mapping, not a second list: a picker that offers four categories
    // is a screen with a smaller list, and the guard must not red it. The threshold is what keeps
    // the noise out of the signal, and this is the case that says so rather than leaving it to the
    // constant's comment.
    const four = `const c = [\n${LABELS.slice(0, 4).map((l) => `  { value: "x", label: "${l}" },`).join("\n")}\n];`;
    // One assertion, so this case is the threshold's and not a second copy of the counter: the
    // counter has its own cases above, and a count here made this case red under a counter mutation
    // that says nothing about the threshold. What is left pins the threshold from below - raise it
    // to four and this reds, which is the only way a constant gets held.
    expect(labelsCarried(four)).toBeLessThan(SECOND_COPY_THRESHOLD);
  });

  it("finds a copy written in a .js file, because the walk takes that extension", () => {
    // A helper written in plain JavaScript is a file a copy can live in, and the first version of
    // this scan never opened one. The tree is built here rather than taken from the repository, so
    // the case is about the walk and the counter rather than about today's files.
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "category-copy-"));
    try {
      const copy = `export const c = [\n${LABELS.slice(0, 6).map((l) => `  "${l}",`).join("\n")}\n];\n`;
      fs.writeFileSync(path.join(dir, "categories.js"), copy);
      const found = walk(dir).map((file) => ({ file: path.basename(file), count: labelsCarried(fs.readFileSync(file, "utf8")) }));
      expect(found).toEqual([{ file: "categories.js", count: 6 }]);
      expect(found.filter((entry) => entry.count >= SECOND_COPY_THRESHOLD)).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("walks scripts as well as the two app trees", () => {
    // Asserted on `scanFiles()`, the list the scan reads, not on `walk()` handed `scripts/`: a deploy
    // helper holding a copy is as much a second list as a screen holding one, and the thing that has
    // to be true is that the scan includes that tree. Against the repository's own tree, because a
    // temporary one would only prove the walk is generic.
    const scriptsDir = path.join(ROOT, "scripts") + path.sep;
    const underScripts = scanFiles().filter((file) => file.startsWith(scriptsDir));
    expect(underScripts.length).toBeGreaterThan(0);
    expect(underScripts.some((file) => file.endsWith(".mjs"))).toBe(true);
  });

  it("takes every extension a module can be written in, and no spec", () => {
    for (const file of ["a.ts", "a.tsx", "a.js", "a.jsx", "a.mjs", "scripts/a.js"]) {
      expect(isScanned(file)).toBe(true);
    }
    expect(isScanned("a.spec.ts")).toBe(false);
    expect(isScanned("a.spec.tsx")).toBe(false);
    expect(isScanned("a.css")).toBe(false);
  });
});

describe("the category list has one home", () => {
  it("keeps no second copy in either app", () => {
    expect(fs.existsSync(path.join(ROOT, "apps/user-ui/src/configs/categories.tsx"))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, "apps/seller-ui/src/utils/categories.tsx"))).toBe(false);
  });

  it("points every reader at the shared module", () => {
    const readers = [
      ["apps/user-ui/src/app/(routes)/shops/page.tsx", "categories={CATEGORY_OPTIONS}"],
      ["apps/user-ui/src/shared/widgets/SidebarMobile.tsx", "CATEGORY_OPTIONS"],
      ["apps/seller-ui/src/shared/modules/auth/create-shop.tsx", "options={CATEGORY_OPTIONS}"],
    ] as const;
    for (const [file, marker] of readers) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      expect(source).toContain("@packages/libs/validation/categories");
      expect(source).toContain(marker);
    }
  });

  it("types the sidebar's prop rather than taking any[]", () => {
    // The shapes matched field for field the day this was swapped, which is exactly why the prop was
    // `any[]` and why a shape change would have gone unnoticed. The type is the check.
    const source = fs.readFileSync(
      path.join(ROOT, "apps/user-ui/src/shared/components/filters/ShopFilterSidebar.tsx"),
      "utf8",
    );
    expect(source).toContain("categories: CategoryOption[]");
    expect(source).not.toContain("categories: any[]");
  });

  it("finds no second copy anywhere in apps, packages or scripts", () => {
    const files = scanFiles();
    const allowed = new Set(ALLOWED.map((entry) => entry.file));
    const copies = files
      .map((file) => ({ file: path.relative(ROOT, file), count: labelsCarried(fs.readFileSync(file, "utf8")) }))
      .filter((entry) => entry.file !== SHARED && entry.count >= SECOND_COPY_THRESHOLD)
      .filter((entry) => !allowed.has(entry.file));
    expect(copies).toEqual([]);
  });

  it("keeps every exemption necessary", () => {
    // Not merely "the file exists": an exemption that outlives the list it was written for is the
    // manifest-entry-naming-a-missing-file shape. This reds the day the seed stops carrying a second
    // list, which is the signal to remove the entry rather than to widen it.
    for (const entry of ALLOWED) {
      const full = path.join(ROOT, entry.file);
      expect(fs.existsSync(full)).toBe(true);
      expect(labelsCarried(fs.readFileSync(full, "utf8"))).toBeGreaterThanOrEqual(SECOND_COPY_THRESHOLD);
    }
  });
});
