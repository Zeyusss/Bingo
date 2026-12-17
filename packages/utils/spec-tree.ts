import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

/**
 * What a spec's own literal has to be true of before the spec can say anything with it.
 *
 * Two kinds of assertion go stale without ever failing:
 *
 *   - A negative case that says a word is not printed. It passes for the wrong reason when
 *     the word is printed nowhere in the build: the fixture never carried it, or the phrase
 *     was reworded months ago. The case then reads as coverage of a suppression and is
 *     coverage of a string that no longer exists.
 *   - A case that pins an href. `expect(href).toBe("/contact")` pins a string; the string is
 *     a destination only while the app serves it, and nothing in the spec notices the day the
 *     page moves.
 *
 * Both questions are answered from the tree on disk, the way
 * `tests/unit/seller-verification-support-link.spec.tsx` reads seller-ui's route list: a route
 * group is not a segment, a dynamic child is the page's own, and an href this app does not own
 * (an absolute URL, a fragment, an empty one) is not a claim about this app at all.
 *
 * A phrase is looked for in the app and package source, never in `tests/`: the spec that
 * asserts a phrase is absent carries that phrase itself, so counting the tests would answer
 * yes for every phrase anyone ever asserted and the reading would be worth nothing.
 */

// Every name here is a tree a build tool writes, not one a person does, and each is skipped for
// that reason rather than by habit:
//   node_modules, .git  - dependencies and history; neither is source anyone authored here.
//   .next, .turbo       - the framework's own build and cache, rewritten by every build.
//   dist, coverage      - compiled output and test reports, both generated from the source beside
//                         them, so a phrase found in one is a phrase the source had when it was
//                         built. They are skipped so a stale build cannot keep a phrase alive
//                         after the source dropped it.
//   tests, __tests__    - not a name skip but a rule: the spec asserting a phrase is absent carries
//                         that phrase itself, so counting the tests would answer yes for every
//                         phrase anyone ever asserted. It is applied where the walk descends.
//
// `build` and `out` are deliberately NOT here. They are ordinary names an app can own -
// apps/admin-ui/src/build exists in this tree today - and a name-based skip would hide authored
// source from every absence assertion, which is the one failure this reading must not have. A
// generated tree at either name is read, and that errs toward "written": a phrase found in build
// output came from source that was built, so the case it guards is at worst one build stale.
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  "dist",
  "coverage",
]);

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

const isTestFile = (name: string): boolean =>
  name.includes(".spec.") || name.includes(".test.") || name.includes(".stories.");

/**
 * The first path segment of every page an app serves, read from its `app` directory.
 *
 * A route group - `(routes)` - is not a segment: `(routes)/contact` is served at `/contact`.
 * A dynamic child, `[id]`, is a segment the page's own caller fills, so it is recorded as it
 * is written and `hrefIsServed` treats a filled one as served.
 */
export const routeSegmentsOf = (appDir: string): Set<string> => {
  const segments = new Set<string>();
  const collect = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (!statSync(full).isDirectory()) continue;
      if (entry.startsWith("(") && entry.endsWith(")")) collect(full);
      else segments.add(entry);
    }
  };
  collect(appDir);
  return segments;
};

/**
 * Whether an href lands on a page the app serves.
 *
 * An href this app does not own - an absolute URL, a fragment, a mailto, an empty one - is
 * true: it is not a claim about this app's pages, and a spec asserting it is asserting
 * something else. The first segment decides the rest, which is what #1848's guard reads and
 * what makes `/order/order-aaaaaa` served while `/support` is not.
 */
export const hrefIsServed = (appDir: string, href: string | null | undefined): boolean => {
  const value = String(href ?? "").trim();
  if (value === "" || value === "#" || value.startsWith("#")) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return true;
  const first = value.split("?")[0].split("/").filter(Boolean)[0];
  if (first === undefined) return true;
  return routeSegmentsOf(appDir).has(first);
};

const phraseCache = new Map<string, string[]>();

/** Every line of app and package source under these roots, read once per root set. */
const sourceLines = (sourceRoots: readonly string[]): string[] => {
  const key = sourceRoots.join("|");
  const cached = phraseCache.get(key);
  if (cached) return cached;

  const lines: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        // A spec carries the phrases it asserts about, so the tests are not source here.
        if (entry === "tests" || entry === "__tests__") continue;
        walk(full);
        continue;
      }
      if (isTestFile(entry)) continue;
      if (!SOURCE_EXTENSIONS.some((extension) => entry.endsWith(extension))) continue;
      lines.push(...readFileSync(full, "utf8").split("\n"));
    }
  };
  for (const root of sourceRoots) walk(root);

  phraseCache.set(key, lines);
  return lines;
};

/**
 * Whether a phrase a spec asserts on is still written anywhere in the app or package source.
 *
 * A case that says a word is not printed is only about a suppression while the word can be
 * printed at all. When this answers false the case is about nothing, and the honest repair is
 * to delete it or to assert the thing the row would actually render - not to leave a green
 * case standing where the defect used to be.
 */
export const phraseIsWritten = (
  sourceRoots: readonly string[],
  phrase: string,
): boolean => {
  const needle = String(phrase);
  if (needle === "") return false;
  return sourceLines(sourceRoots).some((line) => line.includes(needle));
};
