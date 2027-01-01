#!/usr/bin/env node
/**
 * Which .mjs files under scripts/ checkJs covers, and which are only deferred.
 *
 * `scripts/tsconfig.json` is `allowJs: false` over every `.ts` file, so no .mjs in this folder was
 * reached by the scripts typecheck lane: a change to one was checked by nothing but running it.
 * `tsconfig.checkjs.json` is the project that starts covering them, one file at a time, and this is
 * the check that keeps its include list honest against the folder.
 *
 * The question is not "are these type-checked" - that is `tsc -p tsconfig.checkjs.json`, which the
 * spec beside this file runs - but "is every file accounted for". A .mjs that is in neither the
 * include list nor `scripts/checkjs-deferred.json` is a file nobody has decided about, and it is
 * named here rather than sitting silently outside every lane.
 *
 *   node scripts/checkjs-coverage.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/** The config is JSON with comments, and tsc is the only reader that needs them stripped. */
const withoutComments = (text) => text.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

const readJsonc = (file) => JSON.parse(withoutComments(fs.readFileSync(file, "utf8")));

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".mjs")) out.push(full);
  }
  return out;
};

/**
 * What the project covers, what it defers, and what nobody has decided about.
 *
 * `listedButAbsent` and `deferredButAbsent` are the other direction: an include entry or a deferred
 * entry naming a file that is gone. A register that keeps a name after the file left it reads as
 * coverage of something that is not there.
 */
export const coverageOf = ({ root = ROOT } = {}) => {
  const config = readJsonc(path.join(root, "tsconfig.checkjs.json"));
  const checked = (config.include ?? []).map((entry) => entry.split(path.sep).join("/"));
  const deferredPath = path.join(root, "scripts/checkjs-deferred.json");
  const deferredMap = fs.existsSync(deferredPath) ? readJsonc(deferredPath) : {};
  const deferred = Object.keys(deferredMap).map((entry) => entry.split(path.sep).join("/"));
  // A blank reason is not a reason. It is the cheapest way to silence this instrument - add the
  // file, say nothing - and a register whose entries can be empty is a register that agrees with
  // itself, which is the shape the whole check exists to stop.
  const blankReasons = deferred.filter((file) => !String(deferredMap[file] ?? "").trim());
  const present = walk(path.join(root, "scripts")).map((full) => path.relative(root, full).split(path.sep).join("/"));
  const accountedFor = new Set([...checked, ...deferred]);
  return {
    checked,
    deferred,
    present,
    unlisted: present.filter((file) => !accountedFor.has(file)).sort(),
    blankReasons: blankReasons.sort(),
    listedButAbsent: checked.filter((file) => !present.includes(file)).sort(),
    deferredButAbsent: deferred.filter((file) => !present.includes(file)).sort(),
  };
};

export const main = (argv = []) => {
  const rootAt = argv.indexOf("--root");
  const root = rootAt === -1 ? ROOT : path.resolve(argv[rootAt + 1] ?? ROOT);
  const { checked, deferred, present, unlisted, listedButAbsent, deferredButAbsent, blankReasons } = coverageOf({ root });
  const problems = unlisted.length + listedButAbsent.length + deferredButAbsent.length + blankReasons.length;
  if (problems > 0) {
    for (const file of unlisted) {
      console.error(
        `checkjs-coverage: ${file} is in neither tsconfig.checkjs.json nor scripts/checkjs-deferred.json, so nothing has decided whether checkJs covers it`,
      );
    }
    for (const file of listedButAbsent) console.error(`checkjs-coverage: tsconfig.checkjs.json includes ${file}, which is not in the tree`);
    for (const file of deferredButAbsent) console.error(`checkjs-coverage: scripts/checkjs-deferred.json names ${file}, which is not in the tree`);
    for (const file of blankReasons) console.error(`checkjs-coverage: scripts/checkjs-deferred.json defers ${file} with no reason, so nothing says why it is deferred`);
    return 1;
  }
  console.log(
    `checkjs-coverage: ${present.length} .mjs file(s) under scripts/, ${checked.length} covered by checkJs, ${deferred.length} deferred with a reason, 0 unlisted.`,
  );
  return 0;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
