#!/usr/bin/env node
/**
 * Every .mjs file under scripts/ is either covered by checkJs or deferred with a reason.
 *
 * `scripts/tsconfig.json` is `allowJs: false` over every `.ts` file, so no .mjs in this folder was
 * reached by the scripts typecheck lane: a change to one was checked by nothing but running it.
 * `tsconfig.checkjs.json` now covers the whole folder with one glob and names the files it cannot
 * cover yet in `exclude`. This is the check that keeps those two lists equal and keeps the include
 * a glob.
 *
 * The question is not "are these type-checked" - that is `tsc -p tsconfig.checkjs.json`, which the
 * spec beside this file runs, and which ci.yml runs with `--listFiles` - but "is every file
 * accounted for, in both directions". A file excluded from checkJs with no entry in
 * `scripts/checkjs-deferred.json` is a file dropped without a reason; an entry there without an
 * exclude is a reason describing a file that is compiled anyway. An include that is a list rather
 * than the one glob is the gap reopening, because nothing then says which files it leaves out.
 *
 * The population is the tree at HEAD (`git ls-tree`), not the working directory: a file that is not
 * committed is not a file this register is about, and the count of those is printed rather than
 * silently dropped.
 *
 *   node scripts/checkjs-coverage.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/** The one glob the project covers the folder with, and the only include this check accepts. */
export const COVERING_INCLUDE = "scripts/**/*.mjs";

/**
 * How many files checkJs covers today, and the floor this check refuses to go below.
 *
 * The register guards against silence - a file dropped with no reason - and not against growth: a
 * file added to `exclude` with a one-line reason keeps both lists equal, so every other direction
 * stays quiet while the lane covers one file fewer. This number is what makes that cost something.
 * A deferred entry can only be paid down: adding one lowers the covered count, which reds here, and
 * lowering this constant is then a deliberate edit beside the entry that caused it - visible in a
 * diff, the same shape as the patch-id baseline.
 *
 * Raising it is the ordinary case and needs no comment: that is a file paid down.
 */
export const COVERED_FLOOR = 11;

/**
 * How many files checkJs covered at the base of this cut, which is the floor this check really wants.
 *
 * A constant floor is the count the cut that wrote it achieved, so the first pay-down raises the
 * covered count to twelve while the constant stays at eleven - and a regression that defers one file
 * back then lands exactly on eleven and passes. One file of every gain can be lost in silence, and
 * the constant only catches a fall all the way back to where it was written. Deriving the floor from
 * the base tree fixes that in the direction that matters: a pay-down raises the floor by itself, and
 * a later regression is measured against where the register actually was.
 *
 * The base is `--base`, else the merge base with `origin/master`, else `origin/master`. Where none of
 * those can be read - a shallow or promisor-fetched clone, a checkout with no remote branch - this
 * returns null and the caller falls back to COVERED_FLOOR, saying so on the line it prints. It is
 * never silently substituted: a floor that reads as self-maintaining and is not is worse than the
 * constant.
 */
const coveredAtBase = (root, base) => {
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  let sha = base;
  if (!sha) {
    try {
      sha = git(["merge-base", "HEAD", "origin/master"]).trim();
    } catch {
      try {
        sha = git(["rev-parse", "--verify", "--quiet", "origin/master"]).trim();
      } catch {
        return null;
      }
    }
  }
  try {
    const present = git(["ls-tree", "-r", "--name-only", sha, "--", "scripts"])
      .split("\n")
      .filter((line) => line.endsWith(".mjs"));
    let deferred = {};
    try {
      deferred = JSON.parse(git(["show", `${sha}:scripts/checkjs-deferred.json`]));
    } catch {
      deferred = {};
    }
    const deferredSet = new Set(Object.keys(deferred));
    return { sha, covered: present.filter((file) => !deferredSet.has(file)).length };
  } catch {
    return null;
  }
};

/**
 * The shortest reason this check will read.
 *
 * A minimum length is a weak instrument - "not yet, sorry" is longer than "not yet" and says as
 * little - but it stops the cheapest entry, and the register's real defence is the direction checks
 * beside it. What a reason has to carry is what would change it, which is a sentence; this is the
 * length below which no sentence fits.
 */
export const MIN_REASON = 40;

/**
 * The config is JSON with comments, and tsc is the only reader that needs them stripped.
 *
 * Block comments are stripped only where they start a line, because the include glob itself carries a
 * star immediately followed by a slash inside a string: an unanchored strip took the glob apart -
 * measured here, where the check reported its own include as `scripts*.mjs` and refused the tree it
 * ships in. The glob is not spelled out in this sentence on purpose, and the first version of it did
 * spell it, with a zero width space to keep the sequence from reading as a comment - which is an
 * invisible character in a file, and it cost a lint round to find.
 */
const withoutComments = (text) =>
  text.replace(/^\s*\/\/.*$/gm, "").replace(/^\s*\/\*[\s\S]*?\*\//gm, "");

const readJsonc = (file) => JSON.parse(withoutComments(fs.readFileSync(file, "utf8")));

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".mjs")) out.push(full);
  }
  return out;
};

const slashed = (entry) => entry.split(path.sep).join("/");

/**
 * The .mjs files the tree at HEAD carries under scripts/.
 *
 * `git ls-tree` rather than a directory walk, so a compiled or scratch .mjs sitting in a working
 * copy is not counted as a file nobody has decided about. A root that is not a git work tree falls
 * back to the walk, and `population` says which answered so a fixture and a checkout are not read as
 * the same measurement.
 */
const populationOf = (root) => {
  let tracked;
  try {
    tracked = execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD", "--", "scripts"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .filter((line) => line.endsWith(".mjs"))
      .sort();
  } catch {
    return { population: "walk", present: walk(path.join(root, "scripts")).map((full) => slashed(path.relative(root, full))).sort(), untracked: [] };
  }
  const onDisk = walk(path.join(root, "scripts")).map((full) => slashed(path.relative(root, full))).sort();
  return { population: "git", present: tracked, untracked: onDisk.filter((file) => !tracked.includes(file)) };
};

/**
 * What the project covers, what it defers, and every way the two registers can disagree.
 *
 * `checked` is computed from the population rather than read from a list: under one glob that is
 * what the project compiles, and the spec beside this file holds it against `tsc --listFiles`.
 */
export const coverageOf = ({ root = ROOT } = {}) => {
  const config = readJsonc(path.join(root, "tsconfig.checkjs.json"));
  const include = (config.include ?? []).map(slashed);
  const excluded = (config.exclude ?? []).map(slashed);
  const deferredPath = path.join(root, "scripts/checkjs-deferred.json");
  const deferredMap = fs.existsSync(deferredPath) ? readJsonc(deferredPath) : {};
  const deferred = Object.keys(deferredMap).map(slashed);
  const { population, present, untracked } = populationOf(root);
  // A blank reason is not a reason. It is the cheapest way to silence this instrument - add the
  // file, say nothing - and a register whose entries can be empty is a register that agrees with
  // itself, which is the shape the whole check exists to stop.
  const blankReasons = deferred.filter((file) => !String(deferredMap[file] ?? "").trim());
  const shortReasons = deferred.filter((file) => {
    const reason = String(deferredMap[file] ?? "").trim();
    return reason.length > 0 && reason.length < MIN_REASON;
  });
  const deferredSet = new Set(deferred);
  const excludedSet = new Set(excluded);
  return {
    population,
    include,
    checked: present.filter((file) => !deferredSet.has(file)),
    deferred,
    present,
    untracked,
    // An include that is not the one glob leaves files outside every lane with nothing naming them,
    // and an include that is absent or empty is the widest form of that: tsc compiles nothing and
    // every file in the tree would read as covered, because `checked` is computed from the tree.
    missingInclude: include.length === 0,
    wrongInclude: include.filter((entry) => entry !== COVERING_INCLUDE),
    // The two directions between the exclude list and the deferred map.
    excludedWithoutReason: excluded.filter((file) => !deferredSet.has(file)).sort(),
    deferredButCompiled: deferred.filter((file) => !excludedSet.has(file)).sort(),
    blankReasons: blankReasons.sort(),
    shortReasons: shortReasons.sort(),
    excludedButAbsent: excluded.filter((file) => !present.includes(file)).sort(),
    deferredButAbsent: deferred.filter((file) => !present.includes(file)).sort(),
  };
};

export const main = (argv = []) => {
  const rootAt = argv.indexOf("--root");
  const root = rootAt === -1 ? ROOT : path.resolve(argv[rootAt + 1] ?? ROOT);
  // The floor is the base tree's covered count when that can be read, the recorded constant when it
  // cannot, and `--floor` only for a fixture, whose file count is nothing like the tree's.
  const floorAt = argv.indexOf("--floor");
  const baseAt = argv.indexOf("--base");
  const explicitFloor = floorAt === -1 ? null : Number(argv[floorAt + 1] ?? COVERED_FLOOR);
  const atBase = coveredAtBase(root, baseAt === -1 ? null : argv[baseAt + 1]);
  const floor = explicitFloor ?? atBase?.covered ?? COVERED_FLOOR;
  const floorFrom = explicitFloor !== null ? "given" : atBase ? `from ${atBase.sha.slice(0, 8)}` : "recorded, the base tree could not be read";
  const {
    population,
    checked,
    deferred,
    present,
    untracked,
    missingInclude,
    wrongInclude,
    excludedWithoutReason,
    deferredButCompiled,
    blankReasons,
    excludedButAbsent,
    deferredButAbsent,
    shortReasons,
  } = coverageOf({ root });
  const belowFloor = Number.isFinite(floor) && checked.length < floor;
  const problems =
    (missingInclude ? 1 : 0) +
    (belowFloor ? 1 : 0) +
    shortReasons.length +
    wrongInclude.length +
    excludedWithoutReason.length +
    deferredButCompiled.length +
    excludedButAbsent.length +
    deferredButAbsent.length +
    blankReasons.length;
  if (problems > 0) {
    if (missingInclude) {
      console.error(
        `checkjs-coverage: tsconfig.checkjs.json has no include, so tsc compiles nothing while this check reads the tree and calls every file covered - the project must name ${COVERING_INCLUDE}`,
      );
    }
    if (belowFloor) {
      console.error(
        `checkjs-coverage: ${checked.length} file(s) are covered by checkJs and this project's floor is ${floor} (${floorFrom}), so a file joined the deferred register without one being paid down - a pay-down raises the floor by itself, so this is a regression against where the register was`,
      );
    }
    for (const file of shortReasons) {
      console.error(
        `checkjs-coverage: scripts/checkjs-deferred.json defers ${file} with a reason under ${MIN_REASON} characters, and a reason has to say what would change it`,
      );
    }
    for (const entry of wrongInclude) {
      console.error(
        `checkjs-coverage: tsconfig.checkjs.json includes ${entry}, and this project covers ${COVERING_INCLUDE} - a list here is the gap reopening, because a file nobody listed is outside every lane`,
      );
    }
    for (const file of excludedWithoutReason) {
      console.error(
        `checkjs-coverage: tsconfig.checkjs.json excludes ${file} and scripts/checkjs-deferred.json does not name it, so it is outside checkJs with no reason recorded`,
      );
    }
    for (const file of deferredButCompiled) {
      console.error(
        `checkjs-coverage: scripts/checkjs-deferred.json defers ${file} and tsconfig.checkjs.json does not exclude it, so the reason describes a file that is compiled`,
      );
    }
    for (const file of excludedButAbsent) console.error(`checkjs-coverage: tsconfig.checkjs.json excludes ${file}, which is not in the tree`);
    for (const file of deferredButAbsent) console.error(`checkjs-coverage: scripts/checkjs-deferred.json names ${file}, which is not in the tree`);
    for (const file of blankReasons) console.error(`checkjs-coverage: scripts/checkjs-deferred.json defers ${file} with no reason, so nothing says why it is deferred`);
    return 1;
  }
  console.log(
    `checkjs-coverage: ${present.length} .mjs file(s) under scripts/ in the tree at HEAD (${population}), ${checked.length} covered by ${COVERING_INCLUDE} (floor ${floor} ${floorFrom}), ${deferred.length} deferred with a reason, 0 unaccounted` +
      (untracked.length > 0 ? `; ${untracked.length} .mjs file(s) in the working copy are not in the tree and are not counted` : "") +
      ".",
  );
  return 0;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
