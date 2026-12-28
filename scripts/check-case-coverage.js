#!/usr/bin/env node
// Every money write that guards itself with a compare-and-set has a case that asserts the guard.
//
// `sameNumberAsRead` (order-refund-record.ts:225) and `refundableFrom` (settle-pending-refund.ts:41)
// are what make a money write a compare-and-set: the write refuses when the column moved since the
// read. A case for such a write has to assert the guard itself, not only its outcome - a double that
// answers `{ count: 1 }` whatever the where says passes with the guard deleted, which is how the
// drift release shipped green and could not write at all.
//
// The population is every production file that calls one of the two helpers. Each one is registered
// in scripts/case-coverage-register.json with the specs that assert the guard. Three things red:
//
//   - a production file with a guard call and no register entry;
//   - a registered spec that no longer calls the helper its entry requires, inside a
//     `toHaveBeenCalledWith` argument - the half that keeps the register alive;
//   - the number of `needsCase` entries differing from `pinnedNeedsCase`, in either direction.
//
// A `cli` entry is a *.cli.ts whose guard is driven through another registered file: it records the
// site, the covered module and why, and reds if that module is not itself registered or is not one the
// cli file actually imports.
//
// The population is apps/ and packages/ production code. A guard call in a script or a test helper is
// outside it rather than registered as exempt: that is a stated limit, not a hole this check pretends
// to cover.
//
// Usage: node scripts/check-case-coverage.js [--strict] [--json]
const fs = require("node:fs");
const path = require("node:path");

// The tree this runs against. It is the repository, except in the case that proves the check's own
// red: that case builds a small tree, names it with `--root` and reads the JSON, so the script's
// verdict on a tree it did not come with is the thing being asserted.
//
// An argument rather than an environment variable, because a variable is inherited: a value left in
// a shell by another command would change which tree this judged, and nothing in the run would say
// so. `--root` with nothing after it is refused rather than read as the repository, which is the
// same shape of silent default one level down.
const rootArgument = (() => {
  const at = process.argv.indexOf("--root");
  if (at === -1) return null;
  const value = process.argv[at + 1];
  if (!value) {
    console.error("check-case-coverage: --root needs a path; refusing rather than judging the repository by accident.");
    process.exit(2);
  }
  return value;
})();
const ROOT = rootArgument ? path.resolve(rootArgument) : path.join(__dirname, "..");
const REGISTER = path.join(ROOT, "scripts", "case-coverage-register.json");
const GUARDS = ["sameNumberAsRead", "refundableFrom"];
const PROD_ROOTS = ["apps", "packages"];
const SPEC_ROOTS = ["tests"];

const read = (p) => fs.readFileSync(p, "utf8");
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const walk = (dir, out) => {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const next = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "dist", ".git", "coverage"].includes(entry.name)) continue;
      walk(next, out);
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push(next);
    }
  }
  return out;
};

const localCallNames = (text) => {
  const source = stripComments(text);
  const aliases = new Map(GUARDS.map((guard) => [guard, guard]));
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*["']/g)) {
    for (const binding of match[1].split(",")) {
      const [name, alias] = binding.trim().split(/\s+as\s+/);
      if (!name) continue;
      const canonical = name.trim();
      if (GUARDS.includes(canonical) && alias) aliases.set(alias.trim(), canonical);
    }
  }
  return aliases;
};

const guardsCalledIn = (text) => {
  const source = stripComments(text);
  const called = new Set();
  for (const [local, canonical] of localCallNames(text)) {
    if (new RegExp(`\\b${local}\\s*\\(`).test(source)) called.add(canonical);
  }
  return called;
};

const importedFiles = (specPath, text) => {
  const found = new Set();
  const source = stripComments(text);
  const specifiers = [];
  const patterns = [/from\s+["']([^"']+)["']/g, /require\(\s*["']([^"']+)["']\s*\)/g, /jest\.mock\(\s*["']([^"']+)["']/g];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source))) specifiers.push(match[1]);
  }
  for (const specifier of specifiers) {
    const bases = [];
    if (specifier.startsWith(".")) bases.push(path.resolve(path.dirname(specPath), specifier));
    else if (specifier.startsWith("@packages/")) bases.push(path.join(ROOT, "packages", specifier.slice("@packages/".length)));
    for (const base of bases) {
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          found.add(rel(candidate));
          break;
        }
      }
    }
  }
  return found;
};

const stripStrings = (text) =>
  text.replace(/`(?:[^`\\]|\\.)*`/g, '""').replace(/'(?:[^'\\\n]|\\.)*'/g, '""').replace(/"(?:[^"\\\n]|\\.)*"/g, '""');

const assertsHelperInCall = (text, helper) => {
  const source = stripComments(text);
  const names = [...localCallNames(text).entries()].filter(([, canonical]) => canonical === helper).map(([local]) => local);
  for (const match of source.matchAll(/toHaveBeenCalledWith\s*\(/g)) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < source.length && depth > 0) {
      if (source[i] === "(") depth += 1;
      else if (source[i] === ")") depth -= 1;
      i += 1;
    }
    const argument = stripStrings(source.slice(start, i));
    if (names.some((name) => new RegExp(`\\b${name}\\s*\\(`).test(argument))) return true;
  }
  return false;
};

const mentionsGuard = (text) => GUARDS.some((guard) => new RegExp(`\\b${guard}\\b`).test(text));

const importsTransitively = (file, target, depth = 0) => {
  if (depth > 3) return false;
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) return false;
  const direct = importedFiles(full, read(full));
  if (direct.has(target)) return true;
  for (const next of direct) {
    if (next === file) continue;
    if (importsTransitively(next, target, depth + 1)) return true;
  }
  return false;
};

const main = () => {
  const strict = process.argv.includes("--strict");
  const asJson = process.argv.includes("--json");
  const register = JSON.parse(read(REGISTER));
  const entries = register.entries ?? {};

  const production = [];
  for (const dir of PROD_ROOTS) walk(path.join(ROOT, dir), production);
  const helpersOf = new Map();
  const population = production
    .filter((file) => !/\.spec\.|\.test\./.test(file))
    .filter((file) => {
      const called = guardsCalledIn(read(file));
      if (called.size === 0) return false;
      helpersOf.set(rel(file), [...called].sort());
      return true;
    })
    .map(rel)
    .sort();

  const specs = [];
  for (const dir of SPEC_ROOTS) walk(path.join(ROOT, dir), specs);
  const specFiles = specs.filter((file) => /\.spec\.(ts|tsx)$/.test(file));

  const problems = [];
  const checkedSpecPaths = new Set();
  let needsCase = 0;
  let cli = 0;

  for (const file of population) {
    const entry = entries[file];
    if (!entry) {
      problems.push(`${file}: calls a guard and is not in the register`);
      continue;
    }
    if (entry.kind === "cli") {
      cli += 1;
      if (!file.endsWith(".cli.ts")) problems.push(`${file}: kind "cli" on a file that is not *.cli.ts`);
      if (!entry.site) problems.push(`${file}: cli entry has no site`);
      if (!entry.reason) problems.push(`${file}: cli entry has no reason`);
      if (!entry.coveredBy || !entries[entry.coveredBy]) {
        problems.push(`${file}: cli entry's coveredBy (${entry.coveredBy ?? "none"}) is not a registered file`);
      } else if (!importsTransitively(file, entry.coveredBy)) {
        // A field anyone can fill is not an exemption, it is a comment. The cli file has to pull the
        // module it names in, directly or through something it imports.
        problems.push(`${file}: cli entry's coveredBy (${entry.coveredBy}) is not imported by that file, directly or transitively`);
      }
      continue;
    }
    // The helpers this entry names against the ones the file actually calls, for every entry - a
    // `needsCase` row included. It used to sit below the `needsCase` branch's continue, so on the
    // eight rows that owe a case the list was never read, and an entry naming a helper its file does
    // not call passed as silence.
    const called = helpersOf.get(file) ?? [];
    const required = entry.helpers ?? [];
    if (required.length === 0) {
      problems.push(`${file}: entry names no helpers`);
    }
    for (const helper of required) {
      if (!called.includes(helper)) problems.push(`${file}: entry requires ${helper}, which this file does not call`);
    }
    for (const helper of called) {
      if (!required.includes(helper)) problems.push(`${file}: calls ${helper} and the entry does not require it`);
    }
    if (entry.needsCase) {
      needsCase += 1;
      if ((entry.specs ?? []).length > 0) problems.push(`${file}: needsCase true but names specs`);
      continue;
    }
    const specsForFile = entry.specs ?? [];
    if (specsForFile.length === 0) {
      problems.push(`${file}: no specs and needsCase is not set`);
      continue;
    }
    if (required.length === 0) continue;
    let satisfied = true;
    for (const helper of required) {
      let asserted = false;
      for (const spec of specsForFile) {
        checkedSpecPaths.add(spec);
        const full = path.join(ROOT, spec);
        if (!fs.existsSync(full)) {
          problems.push(`${file}: spec ${spec} does not exist`);
          continue;
        }
        if (assertsHelperInCall(read(full), helper)) {
          asserted = true;
          break;
        }
      }
      if (!asserted) {
        problems.push(`${file}: no spec asserts ${helper} inside a toHaveBeenCalledWith argument`);
        satisfied = false;
      }
    }
    if (!satisfied) problems.push(`${file}: no spec asserts the guard`);
  }

  for (const file of Object.keys(entries)) {
    if (!population.includes(file)) problems.push(`${file}: registered but calls no guard`);
  }
  if (typeof register.pinnedNeedsCase !== "number") {
    problems.push("register has no pinnedNeedsCase");
  } else if (register.pinnedNeedsCase !== needsCase) {
    problems.push(`needsCase count is ${needsCase} and pinnedNeedsCase is ${register.pinnedNeedsCase} - the pin only goes down, one row at a time`);
  }

  const summary = {
    // The tree this run judged. Printed on every run, not only when `--root` names one: a lane
    // reporting "every check exited 0" is reporting on a population, and the population is only
    // the repository when the root says so.
    root: ROOT,
    population: population.length,
    entries: Object.keys(entries).length,
    needsCase,
    pinnedNeedsCase: register.pinnedNeedsCase ?? null,
    cli,
    specsChecked: checkedSpecPaths.size,
    problems,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`case coverage: ${summary.population} guard-calling file(s), ${summary.entries} registered`);
    console.log(`  needsCase ${summary.needsCase} (pinned ${summary.pinnedNeedsCase}), cli ${summary.cli}, spec path(s) checked ${summary.specsChecked}`);
    console.log(`  walked ${summary.root}`);
    for (const problem of problems) console.log(`  PROBLEM  ${problem}`);
  }
  if (strict && problems.length > 0) process.exit(1);
};

main();
