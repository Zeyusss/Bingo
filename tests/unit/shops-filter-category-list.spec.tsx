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
// never had: it pins that the copies stay gone, that the readers import the shared module, and - the
// part that scales - that no file anywhere carries a second copy of the labels, which is what a new
// list looks like on the day someone writes it.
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

/** How many of the canonical labels a source carries as a `label: "<label>"` entry. */
const labelsDeclared = (source: string): number =>
  LABELS.filter((label) => maskComments(source).includes(`label: "${label}"`)).length;

/** A file holding a handful is a mapping; a file holding most of them is a second list. */
const SECOND_COPY_THRESHOLD = 5;

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
};

describe("the scanner", () => {
  it("counts a declared list and ignores one named in a comment", () => {
    const list = `export const c = [\n${LABELS.slice(0, 6).map((l) => `  { value: "x", label: "${l}" },`).join("\n")}\n];`;
    expect(labelsDeclared(list)).toBe(6);
    const commented = `// ${LABELS.slice(0, 6).map((l) => `{ value: "x", label: "${l}" }`).join(" ")}\nexport const c = [];`;
    expect(labelsDeclared(commented)).toBe(0);
  });

  it("does not mistake a list of other options for the categories", () => {
    const sort = `[{ value: "relevance", label: "Most Relevant" }, { value: "newest", label: "Newest First" }]`;
    expect(labelsDeclared(sort)).toBe(0);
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

  it("finds no second copy anywhere in apps or packages", () => {
    const files = [...walk(path.join(ROOT, "apps")), ...walk(path.join(ROOT, "packages"))];
    const copies = files
      .map((file) => ({ file: path.relative(ROOT, file), count: labelsDeclared(fs.readFileSync(file, "utf8")) }))
      .filter((entry) => entry.file !== SHARED && entry.count >= SECOND_COPY_THRESHOLD);
    expect(copies).toEqual([]);
  });
});
