#!/usr/bin/env node
/**
 * Every repo path a spec names as a literal must name a file that exists.
 *
 * Why this exists (row 3454): #2452 renamed `scripts/purge-case-photos.mjs` to `.ts`, and a spec
 * that read the old name as text stopped the suite from loading - in CI, at the moment of the
 * rename, with nothing pointing at the spec. The affected-set selector cannot see it: its closure
 * runs over `apps/` and `packages/` and follows import specifiers, so a path held in a string is
 * not an edge. This is the instrument for that edge. It is a check, not a rewrite of the specs.
 *
 * What it covers: a string literal in `tests/` that names a path under `scripts/`, `apps/` or
 * `packages/` and carries a file extension, when the file shows it is a READ of the tree - the
 * literal is joined from `__dirname` or the repo root, passed to a same-file helper that joins
 * from one of those, or sits in a list such a helper joins. Both shapes the row counted are here:
 * the path written into the call, and the path kept in a list the read joins.
 *
 * What it does not cover, printed on every run rather than left to be found:
 * - a path assembled at runtime from something that is not a literal - a directory walk, or a list
 *   built in another module. Reading those is a different instrument, and this one does not guess.
 * - a path passed as data rather than read - a test double's `{ file: "apps/..." }`, a fabricated
 *   name a unit under test is asked to classify. Those name no file because they are not paths.
 * - prose. Comments are stripped first, so a comment explaining that something used to live at an
 *   old path is text, not a read.
 *
 * Declared exceptions are named here with their reason, and there is one: a spec that passes a
 * path it knows is absent, to prove the selector refuses it. An exception is a reason, not a list.
 *
 * Exit 1 on any literal that names a path which is not there, naming the file and the line.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const TEST_ROOT = path.join(ROOT, "tests");
const SOURCE_DIRS = ["scripts", "apps", "packages"];
const ROOT_CONSTANTS = ["__dirname", "ROOT", "REPO_ROOT", "REPO"];
const EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".yaml", ".yml", ".md", ".prisma", ".css",
]);

/**
 * The floor this guard's own numbers may not fall below.
 *
 * A resolver that breaks silently reads fewer paths, finds nothing missing, and prints a true
 * verdict that means nothing - which is the failure this row exists to prevent, applied to the
 * guard itself. The count falling is the signal, so the count is asserted the way the tree's
 * spec baseline is: against a recorded number, dated, with the reason it was recorded.
 *
 * A legitimate change can move these down - a spec that stops reading a file, a path that moves
 * into a helper the scan resolves - and when it does, the floor moves in the same commit that
 * moves the count, and the commit says why. Lowering a floor without that is how a guard stops
 * being one.
 */
const FLOORS = {
  distinct: { count: 119, date: "2026-12-21", why: "paths named when the guard was written" },
  sites: { count: 194, date: "2026-12-21", why: "literal sites naming them at the same head" },
};

const EXCEPTIONS = [
  {
    file: "tests/unit/refunded-minor-lowering-writes.spec.ts",
    path: "apps/fixture.ts",
    why: "The source is an in-memory string handed to `ts.createSourceFile`; the path is the label it is parsed under, not a file the case reads. The case asserts on the parsed tree.",
  },
  {
    file: "tests/unit/affected-specs-selector.spec.ts",
    path: "apps/order-service/src/utils/not-a-file.ts",
    why: "The case passes a path it knows is absent to prove the selector exits 2 rather than selecting around it. The absence is the assertion.",
  },
];

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
};

/** The text with comments blanked, so prose naming an old path is not read as a read. */
const withoutComments = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (line, lead) => lead + " ".repeat(line.length - lead.length));

/** Helpers in this file that resolve a path from the tree: `read`, `source`, and the like. */
const readHelpers = (lines) => {
  const helpers = new Set();
  const joins = (text) => ROOT_CONSTANTS.some((constant) => text.includes(constant));
  lines.forEach((line, index) => {
    const arrow = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(line);
    if (arrow && joins(lines.slice(index, index + 4).join("\n"))) helpers.add(arrow[1]);
    const fn = /^\s*(?:export\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line);
    if (fn && joins(lines.slice(index, index + 12).join("\n"))) helpers.add(fn[1]);
  });
  return helpers;
};

/** Lists in this file that a read helper joins, so a path kept in a list is still a claim. */
const joinedLists = (text, helpers) => {
  const lists = new Map();
  const pattern = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([\s\S]*?)\]/g;
  let match;
  while ((match = pattern.exec(text))) lists.set(match[1], match[2]);
  const used = new Set();
  for (const name of lists.keys()) {
    for (const helper of helpers) {
      if (new RegExp(`\\b${helper}\\s*\\([^)]*\\b${name}\\b`).test(text)) used.add(name);
    }
  }
  return [...used].map((name) => lists.get(name));
};

/**
 * A literal that names a repo file: under a source dir, with an extension, and not a glob.
 *
 * A literal written from the spec's own directory - `join(__dirname, "../../scripts/x.mjs")` - is
 * resolved against that directory first. That shape is the one that broke the suite in #2452, and
 * a check that only understood paths written from the root would have watched it happen.
 */
const repoPathOf = (value, fromFile) => {
  if (value.includes("*") || value.endsWith("/") || /\s/.test(value)) return null;
  if (!EXTENSIONS.has(path.extname(value))) return null;
  const candidates = [];
  if (SOURCE_DIRS.includes(value.replace(/^\.\//, "").split("/")[0])) candidates.push(value.replace(/^\.\//, ""));
  if (value.startsWith(".")) {
    const resolved = path.relative(ROOT, path.resolve(path.dirname(fromFile), value)).split(path.sep).join("/");
    if (!resolved.startsWith("..")) candidates.push(resolved);
  }
  return candidates.find((candidate) => SOURCE_DIRS.includes(candidate.split("/")[0])) ?? null;
};

/**
 * Paths written as segments: `join(ROOT, "scripts", "check-attribution-names.js")`. The literal
 * that carries the extension is not a path on its own, so the call's string segments are joined
 * and the result is the claim. This is the shape most of the tree uses and the first version of
 * this check missed it entirely.
 */
const segmentClaims = (line) => {
  const claims = [];
  if (!/\bjoin\s*\(/.test(line)) return claims;
  // A tree join starts from a root the file resolved from the repo. `join(root, ...)` on a
  // mkdtemp directory is a fixture being written, not a path being read.
  if (!ROOT_CONSTANTS.some((constant) => line.includes(constant))) return claims;
  const segments = [...line.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((match) => match[1] ?? match[2] ?? "");
  const kept = segments.filter((segment) => segment !== "" && !segment.startsWith(".."));
  for (let start = 0; start < kept.length; start += 1) {
    const joined = kept.slice(start).join("/").replace(/\/+/g, "/");
    if (SOURCE_DIRS.includes(joined.split("/")[0]) && EXTENSIONS.has(path.extname(joined))) claims.push(joined);
  }
  return claims;
};

const exceptions = new Set(EXCEPTIONS.map((entry) => `${entry.file}\u0000${entry.path}`));
const findings = [];
const covered = new Map();
const unread = [];

for (const file of walk(TEST_ROOT)) {
  const relative = path.relative(ROOT, file).split(path.sep).join("/");
  const text = withoutComments(fs.readFileSync(file, "utf8"));
  const lines = text.split("\n");
  const helpers = readHelpers(lines);
  const lists = joinedLists(text, helpers);
  let named = 0;

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("*")) return;
    const literal = /"([^"\n]*)"|'([^'\n]*)'/g;
    let match;
    while ((match = literal.exec(line))) {
      const value = match[1] ?? match[2] ?? "";
      const repoPath = repoPathOf(value, file);
      if (!repoPath) continue;
      const claimed =
        ROOT_CONSTANTS.some((constant) => line.includes(constant)) ||
        [...helpers].some((helper) => new RegExp(`\\b${helper}\\s*\\(`).test(line)) ||
        lists.some((list) => list.includes(value));
      // `existsSync(...)` on the same line is a case asserting a path is absent, not reading it.
      if (!claimed || line.includes("existsSync")) continue;
      named += 1;
      const at = `${relative}:${index + 1}`;
      if (!covered.has(repoPath)) covered.set(repoPath, []);
      covered.get(repoPath).push(at);
      if (exceptions.has(`${relative}\u0000${repoPath}`)) continue;
      if (!fs.existsSync(path.join(ROOT, repoPath))) findings.push({ at, repoPath });
    }

    if (line.includes("existsSync")) return;
    for (const repoPath of segmentClaims(line)) {
      named += 1;
      const at = `${relative}:${index + 1}`;
      if (!covered.has(repoPath)) covered.set(repoPath, []);
      covered.get(repoPath).push(at);
      if (exceptions.has(`${relative}\u0000${repoPath}`)) continue;
      if (!fs.existsSync(path.join(ROOT, repoPath))) findings.push({ at, repoPath });
    }
  });

  if (named === 0 && /readFileSync\s*\(/.test(text)) unread.push(relative);
}

const distinct = [...covered.keys()].sort();
const sites = [...covered.values()].reduce((total, list) => total + list.length, 0);
const scanned = walk(TEST_ROOT).length;

const unreadable = [];
if (scanned === 0) unreadable.push("the walk found no test files");
if (distinct.length === 0) unreadable.push("the walk resolved no literal repo path");
if (distinct.length < FLOORS.distinct.count) {
  unreadable.push(
    `${distinct.length} distinct path(s) against a floor of ${FLOORS.distinct.count} (${FLOORS.distinct.date}, ${FLOORS.distinct.why})`,
  );
}
if (sites < FLOORS.sites.count) {
  unreadable.push(`${sites} literal site(s) against a floor of ${FLOORS.sites.count} (${FLOORS.sites.date}, ${FLOORS.sites.why})`);
}

if (unreadable.length) {
  console.error("test repo paths: this run read less than it must, so its verdict is not a pass\n");
  for (const reason of unreadable) console.error(`  ${reason}`);
  console.error("");
  console.error("A count that falls means the resolver broke, not that the tree is clean. If the drop is");
  console.error("legitimate, lower the floor in the same commit that lowers the count and say why.");
  process.exit(2);
}

if (findings.length) {
  console.error(`test repo paths: ${findings.length} literal path(s) name a file that is not there\n`);
  for (const finding of findings) console.error(`  ${finding.at} names ${finding.repoPath}`);
  console.error("\nA renamed or deleted file leaves a spec pointing at it. Update the spec, or the read, in this cut.");
}

console.log(
  `test repo paths: ${distinct.length} distinct path(s) named by ${sites} literal(s) in tests/, ${findings.length === 0 ? "all present" : `${findings.length} missing`}`,
);
console.log(`declared exceptions: ${EXCEPTIONS.length}`);
console.log(
  `not covered: ${unread.length} file(s) call readFileSync and name no literal path this check can resolve - a directory walk, or a list built in another module.`,
);

process.exit(findings.length ? 1 : 0);
