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

/** The keys of the `subCategories` object, whatever whitespace the writer used before `[`. */
const bucketKeys = (masked: string): string[] => {
  const at = masked.indexOf("subCategories");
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
