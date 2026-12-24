// Every subcategory bucket in the site-config seed is keyed by a category that seed actually has.
//
// It was not: the seed offered "Toys & Games" and keyed its bucket "Toys Games", without the
// ampersand. The seller's product form reads `subCategories[selectedCategory] || []`, so picking
// Toys & Games gave an empty subcategory list under a field the form requires - a seller could not
// list a toy at all, and nothing said why. Two lists written by hand in one file drift the same way
// two files do, and only a comparison finds it.
//
// The seed's categories and its buckets are both read out of the source rather than imported,
// because importing the seed opens a Prisma client and runs it. That keeps this case about the
// file's own consistency, which is the fact that was wrong.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const SEED = "apps/api-gateway/src/libs/initializeSiteConfig.ts";

/** Comments blanked, so a label named in prose is not read as a list entry. */
const maskComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** The quoted strings inside the first `[...]` that follows `marker`. */
const stringsAfter = (masked: string, marker: string): string[] => {
  const at = masked.indexOf(marker);
  if (at < 0) return [];
  const open = masked.indexOf("[", at);
  const close = masked.indexOf("]", open);
  if (open < 0 || close < 0) return [];
  return [...masked.slice(open, close).matchAll(/"([^"]+)"/g)].map((match) => match[1]);
};

/**
 * The field itself, not any identifier that merely starts with it.
 *
 * `indexOf("subCategories")` found `subCategoriesRenamed:` too, so a rename of the field would leave
 * this file green while the seller's form - which reads `subCategories[selectedCategory]` - broke.
 * The assertion looked like it pinned the field and was pinning a prefix. The eight-entry floor
 * below catches a parse that finds nothing; this boundary catches one that finds the wrong field,
 * and the two are different failures.
 */
const SUBCATEGORY_KEY = /subCategories\s*:/;

/** The keys of the `subCategories` object, whatever whitespace the writer used before `[`. */
const bucketKeys = (masked: string): string[] => {
  const at = masked.search(SUBCATEGORY_KEY);
  if (at < 0) return [];
  const open = masked.indexOf("{", at);
  let depth = 0;
  let end = masked.length;
  for (let i = open; i < masked.length; i += 1) {
    if (masked[i] === "{") depth += 1;
    if (masked[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  return [...masked.slice(open, end).matchAll(/^\s*"([^"]+)"\s*:\s*\[/gm)].map((match) => match[1]);
};

it("keys every subcategory bucket with a category the seed offers", () => {
  const masked = maskComments(fs.readFileSync(path.join(ROOT, SEED), "utf8"));
  const categories = stringsAfter(masked, "categories:");
  const keys = bucketKeys(masked);
  // A parse that found nothing would pass the comparison below for the wrong reason.
  expect(categories.length).toBeGreaterThanOrEqual(8);
  expect(keys.length).toBeGreaterThanOrEqual(8);
  expect(keys.filter((key) => !categories.includes(key))).toEqual([]);
});

it("does not find the bucket under a field that only starts with its name", () => {
  // The red-without for the boundary above. With a prefix match this returns the ten keys for a
  // renamed field, so the case above would keep passing while the seller's form read a field the
  // seed no longer has - the shape of a check that cannot fail. The rename is the mutation, and it
  // is a real one: the field moved twice in this file's history.
  const masked = maskComments(fs.readFileSync(path.join(ROOT, SEED), "utf8"));
  expect(bucketKeys(masked).length).toBeGreaterThanOrEqual(8);

  const renamed = masked.replace(/subCategories\s*:/, "subCategoriesRenamed:");
  expect(renamed).not.toBe(masked);
  expect(bucketKeys(renamed)).toEqual([]);
});
