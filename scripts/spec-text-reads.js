#!/usr/bin/env node
/**
 * Which spec reads which file as text.
 *
 * The problem this exists for: a spec that reads a file as text imports nothing, so a changed-file
 * selection never reaches it. Three landings in four days went red on `main` because a cut moved a
 * number or a word inside a script or a job file and the spec that pins that text was not in
 * anybody's selection - `tests/unit/objectid-id-column-acceptance.spec.ts` pinning a header literal
 * in `scripts/check-objectid-columns.mjs` (#2770), and `tests/unit/refund-sweep-guards.spec.ts:178`
 * pinning a counter literal in `apps/order-service/src/jobs/order-lifecycle.job.ts` (#2810).
 *
 * The map is static and committed (`tests/spec-text-reads.json`), not derived at check time: a
 * derived grep over `tests/` for a basename misses a path built at runtime, and the reader and the
 * read sit in different directories with no import between them. The map is kept honest in both
 * directions by `tests/unit/spec-text-reads.spec.ts`: a file a spec reads as text that is not in the
 * map fails, and an entry nothing reads any more fails too - otherwise the map becomes the stale
 * thing it replaced.
 *
 * Usage:
 *   node scripts/spec-text-reads.js            print the map the tree currently produces
 *   node scripts/spec-text-reads.js --write    rewrite tests/spec-text-reads.json from the tree
 *   node scripts/spec-text-reads.js --check    exit 1 if the map and the tree disagree
 *   node scripts/spec-text-reads.js --changed <path> [<path>...]
 *                                              print the specs to run for those changed files
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const MAP_PATH = path.join(ROOT, "tests", "spec-text-reads.json");
const SCAN_DIRS = ["tests"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "coverage", ".git"]);
const SPEC_FILE = /\.(ts|tsx|mjs|js)$/;

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (SPEC_FILE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Repo-relative posix path, or null when the candidate is outside the repo. */
const rel = (p) => {
  const r = path.relative(ROOT, p);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
  return r.split(path.sep).join("/");
};

/**
 * The files one read site names.
 *
 * Only string literals are read, and a literal counts only when it resolves to a file that exists -
 * which is what separates a path from `"utf8"`, `"en"`, or a fragment of a message. Two bases are
 * tried because both spellings are in the tree: relative to the spec (`../../scripts/x.mjs`) and
 * relative to the repo root (`scripts/x.mjs`).
 */
const targetsOf = (specAbs, argument) => {
  const found = new Set();
  const literals = [...argument.matchAll(/["'`]([^"'`$\n]+)["'`]/g)].map((m) => m[1]);
  for (const literal of literals) {
    if (!literal.trim() || literal.includes("\n")) continue;
    for (const base of [path.dirname(specAbs), ROOT]) {
      const resolved = path.resolve(base, literal);
      if (!isFile(resolved)) continue;
      const r = rel(resolved);
      if (r) found.add(r);
    }
  }
  return [...found];
};

/** Every spec -> file read in the tree, as { file: [specs...] }. */
const scan = (root = ROOT) => {
  const map = {};
  const files = [];
  for (const dir of SCAN_DIRS) {
    const abs = path.join(root, dir);
    if (fs.existsSync(abs)) walk(abs, files);
  }
  for (const specAbs of files) {
    const source = fs.readFileSync(specAbs, "utf8");
    const spec = rel(specAbs);
    for (const m of source.matchAll(/readFileSync\(\s*([\s\S]{0,200}?)\)\s*[,)]/g)) {
      for (const target of targetsOf(specAbs, m[1])) {
        (map[target] = map[target] || new Set()).add(spec);
      }
    }
  }
  const out = {};
  for (const key of Object.keys(map).sort()) out[key] = [...map[key]].sort();
  return out;
};

/** What the map and the tree disagree about, in both directions. */
const compare = (recorded, found) => {
  const missing = Object.keys(found).filter((file) => !(file in recorded));
  const stale = Object.keys(recorded).filter((file) => !(file in found));
  const changedReaders = Object.keys(found)
    .filter((file) => file in recorded)
    .filter((file) => recorded[file].join("\n") !== found[file].join("\n"));
  return { missing, stale, changedReaders };
};

const readMap = () => JSON.parse(fs.readFileSync(MAP_PATH, "utf8"));

const specsFor = (map, changed) =>
  [...new Set(changed.flatMap((file) => map[file] || []))].sort();

/**
 * The `--write` fence.
 *
 * `--write` is this instrument's own failure mode: the map is the check, and a map a machine can
 * regenerate whenever it reds is a check that cannot fail - the family this row belongs to. So it
 * refuses under `CI`, `GITHUB_ACTIONS` or `CONTINUOUS_INTEGRATION`, and CI runs the script without
 * the flag: accepting a change to the map is a local step a person takes and commits, and it shows
 * up in the diff as a change to a checked-in file. The fence has its own case, because a fence
 * nothing tests is a fence the next person removes. Same shape as the raw-command gate's.
 */
const writeRefusal = (env) => {
  const set = ["CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION"].filter((name) => {
    const value = env?.[name];
    return value !== undefined && value !== "" && value !== "false" && value !== "0";
  });
  if (set.length === 0) return null;
  return `spec-text-reads: --write refused under ${set.join(", ")}. A map that can be regenerated in CI is a check that cannot fail; accept the change locally and commit tests/spec-text-reads.json instead.`;
};

const main = (argv) => {
  if (argv.includes("--write")) {
    const refusal = writeRefusal(process.env);
    if (refusal) {
      console.error(refusal);
      return 2;
    }
    const found = scan();
    fs.writeFileSync(MAP_PATH, JSON.stringify(found, null, 2) + "\n");
    console.log(`spec-text-reads: wrote ${Object.keys(found).length} file(s) to ${path.relative(ROOT, MAP_PATH)}`);
    return 0;
  }
  const changedAt = argv.indexOf("--changed");
  if (changedAt !== -1) {
    const changed = argv.slice(changedAt + 1).filter((a) => !a.startsWith("--"));
    if (changed.length === 0) {
      console.error("spec-text-reads: --changed needs at least one path");
      return 1;
    }
    const map = readMap();
    const specs = specsFor(map, changed.map((c) => c.split(path.sep).join("/")));
    if (specs.length === 0) {
      console.log("spec-text-reads: no spec reads any of those files as text");
      return 0;
    }
    for (const spec of specs) console.log(spec);
    return 0;
  }
  const recorded = fs.existsSync(MAP_PATH) ? readMap() : {};
  const found = scan();
  const { missing, stale, changedReaders } = compare(recorded, found);
  if (argv.includes("--check")) {
    if (missing.length === 0 && stale.length === 0 && changedReaders.length === 0) {
      console.log(`spec-text-reads: ${Object.keys(found).length} file(s) read as text, the map agrees`);
      return 0;
    }
    for (const file of missing) console.log(`PROBLEM not in the map: ${file} - read by ${found[file].join(", ")}`);
    for (const file of stale) console.log(`PROBLEM stale entry: ${file} - no spec reads it any more`);
    for (const file of changedReaders)
      console.log(`PROBLEM readers changed: ${file} - map says ${recorded[file].join(", ")}, tree says ${found[file].join(", ")}`);
    console.log("spec-text-reads: run `node scripts/spec-text-reads.js --write` after checking the diff");
    return 1;
  }
  console.log(JSON.stringify(found, null, 2));
  return 0;
};

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { scan, compare, specsFor, targetsOf, writeRefusal, MAP_PATH };
