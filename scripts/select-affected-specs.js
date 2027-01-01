#!/usr/bin/env node
// Which specs a change can reach, before a push.
//
// The gap, measured on #1754: the selector a lane runs before pushing stopped at the
// direct importers of a changed module. `packages/utils/refund-copy.ts` has direct
// importers, and two specs - order-page-refund-method-render and
// order-page-cash-refund-line - render the buyer's order page, which imports that module
// itself. They are one hop further out and structurally invisible to a set built from
// direct importers, so the lane's set missed them and a filename filter
// (refund|settle|dispute|chargeback|cancel|money|notification|buyer over
// tests/unit/*.spec.ts*) caught them by luck. Two populations that happened to overlap.
//
//     node scripts/select-affected-specs.js [--base origin/master] [--files a.ts,b.tsx]
//                                          [--max-hops N] [--files-only] [--json]
//
// What it does: the changed paths, the importer closure of each through apps/ and
// packages/ to a fixed point, every spec that imports anything in that closure, and the
// union of that with the filename-area selector. The filename filter is kept, not
// replaced: it is a guess about words in a name, the closure is structural, and a change
// can be caught by either. What the union costs is printed, because a selector whose
// price nobody read is a selector that gets turned off.
//
// The printed counts are not coverage, and the output says so. The by-name arm matches each
// spec's own filename, so it selects the same set whatever the diff contains: a one-file YAML
// change with no source in it reports the same by-name count as a change to the refund module.
// So the run prints the unique selected total, the part that responded to the diff (changed
// specs and dependency matches), and the by-name part as a fixed baseline of the tree, with the
// reason counts marked as overlapping rather than additive.
//
// Every selected file says which selector chose it - `closure(2)`, `text(scripts/x.js)`,
// `filename(refund)`, `changed` - because the failure on #1754 was not that the set was wrong,
// it was that nobody could see which set a spec was in.
//
// Two edges were added on 23 December for changes this closure could not see at all. A change
// under `tests/helpers/` had no edge to the specs that import it, because the walk only indexed
// `apps/` and `packages/`; the helpers are a source root now, so a spec that imports one is a
// dependent the ordinary way. And a spec that spawns a script under `scripts/` imports nothing
// from it, so no import graph can ever carry that edge: a spec whose own source names
// `scripts/<name>` depends on that file. That scan rides on the read the closure already does
// for each spec, so it adds no measurable time - measured on 23 December, five runs each:
// 0.258s with the edge against 0.254s without.
//
// The three changes that cost windows before this - #2601 broke five pr-verdict specs, #2607
// broke two typecheck-gate specs, and a helpers change left 73 importing specs to a hand-grep -
// were all found by CI's full run after a lane had gone green locally. The set was not empty in
// any of them: a `scripts/` change selected 317 specs and a `tests/helpers/` change selected 317,
// and none of the 317 responded to the diff. Noise that reads as coverage is the failure this
// closes, not an empty set.
//
// The closure has no hop limit by default, and the fan-in is reported instead: a change
// to a hub (packages/libs/prisma, packages/libs/redis) reaches most of the tree, and the
// honest answer there is a line that says so - "812 of 1030 specs" - rather than a
// silent cap. --max-hops N exists for the lane that wants a smaller set; when it binds,
// the run says it bound and how many files were left at the boundary, so a set cut short
// cannot be read as a complete one.
//
// Exit codes: 0 the selection was produced (empty is a selection, and it says so);
// 2 the selection could not be produced - git failed, or --files names a path that is
// not on disk. Never 0 for a run that did not happen.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
// `tests/helpers` is here for the same reason `apps/` and `packages/` are: a changed file the walk
// does not index has no importers, so every spec that imports it is invisible. A helper is
// imported by specs, never the other way round, so the closure it produces is one hop wide.
const SOURCE_DIRS = ["apps", "packages", "tests/helpers"];
// The spec population is what the two jest configs collect, not what a filename looks like.
//
// `jest.unit.config.js` declares `roots: ["<rootDir>/tests/unit"]` and no `testMatch`, so jest's
// default applies there: `**/?(*.)+(spec|test).[jt]s?(x)`, and everything under a `__tests__/`
// directory. `jest.integration.config.js` declares its own `testMatch: ["**/*.spec.ts"]`.
//
// The rule this replaces was `.spec.tsx?` for both roots. That is right for integration and wrong
// for unit: `tests/unit/e2e-wait-until.spec.js` is collected and run, and the selector could not
// see it at all - not unselected, uncounted - so a change to the job file it reads selected 347
// specs and not that one.
//
// Held to the configs by `tests/unit/affected-specs-selector.spec.ts`, which reads both files, runs
// jest's own `--listTests` for each, and fails when the population here stops being the population
// that runs. A rule derived once and then remembered is exactly how this one went wrong.
// The prefix group is `.*\.` rather than `[^/]+\.`, and the difference is not cosmetic: jest's
// default allows a name with no prefix and one whose prefix is only a dot, so `tests/unit/.spec.ts`
// is collected and `[^/]+\.` - which needs a character before the dot - did not accept it. A
// repeated-segment name like `x.spec.test.ts` was already accepted, because `[^/]+` matches dots;
// the dotfile was the shape the two really disagreed on. Written to match jest's default, not to
// match the files that happen to exist: a rule that coincides with a tool's behaviour and does not
// say so reads as equivalent, and the next person to change either one assumes they cannot diverge.
const SPEC_ROOTS = [
  {
    dir: "tests/unit",
    accepts: (file) => file.includes("/__tests__/") || /(?:^|\/)(?:.*\.)?(?:spec|test)\.[jt]sx?$/.test(file),
  },
  { dir: "tests/integration", accepts: (file) => /\.spec\.ts$/.test(file) },
];
const IS_SPEC = (file) => SPEC_ROOTS.some((root) => file.startsWith(`${root.dir}/`) && root.accepts(file));
// The filename-area selector, unchanged from the one the lanes ran by hand. It is a
// guess about a name, which is why it is a union with the closure and not the rule.
const FILENAME_AREA = /refund|settle|dispute|chargeback|cancel|money|notification|buyer/i;
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", ".git", "coverage", "__pycache__"]);
const RESOLUTIONS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx", ".js", ".jsx", ".mjs", ".cjs"];

class CannotRun extends Error {}

const TYPESCRIPT = (name) => /\.tsx?$/.test(name) && !name.endsWith(".d.ts");
// A spec root is walked for what jest collects there, which is not only TypeScript: the unit config
// runs `tests/unit/e2e-wait-until.spec.js` today.
const JAVASCRIPT_OR_TYPESCRIPT = (name) => /\.(?:ts|tsx|js|jsx)$/.test(name) && !name.endsWith(".d.ts");

const walk = (root, dir, out = [], accept = TYPESCRIPT) => {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, rel, out, accept);
    } else if (accept(entry.name)) {
      out.push(rel);
    }
  }
  return out;
};

// Every specifier a file names, in the four shapes this tree writes them:
// `from "x"`, `require("x")`, `import("x")`, and a side-effect `import "x"`.
const specifiersOf = (text) => {
  const found = new Set();
  const paired = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["']([^"']+)["']/g;
  const bare = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  for (const re of [paired, bare]) {
    let match;
    while ((match = re.exec(text)) !== null) found.add(match[1]);
  }
  return [...found];
};

// Where a specifier lands, or null for a package outside this tree. The aliases are the
// ones tsconfig.base.json declares, plus admin-ui's own "@/" - the same four the rest of
// the repo's readers use.
const resolveSpecifier = (spec, fromFile, exists) => {
  let base;
  if (spec.startsWith(".")) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  } else if (spec.startsWith("@packages/")) {
    base = `packages/${spec.slice("@packages/".length)}`;
  } else if (spec.startsWith("packages/") || spec.startsWith("apps/")) {
    base = spec;
  } else if (spec.startsWith("@/")) {
    base = `apps/admin-ui/src/${spec.slice(2)}`;
  } else {
    return null;
  }
  // A nodenext import names the emitted file: "./x.js" is "./x.ts" here.
  const candidates = [base];
  if (/\.(?:js|jsx|mjs|cjs)$/.test(base)) candidates.unshift(base.replace(/\.(?:js|jsx|mjs|cjs)$/, ""));
  for (const candidate of candidates) {
    for (const suffix of RESOLUTIONS) {
      if (exists(candidate + suffix)) return candidate + suffix;
    }
  }
  return null;
};

/**
 * The selection, as data. Pure enough to test: `root` and `changed` are arguments, and
 * nothing is read outside them.
 *
 * Returns:
 *   sources   every file the walk indexed under apps/ and packages/
 *   closure   Map file -> hops, the changed files at 0
 *   specs     [{ file, reasons: string[], hops }], sorted by file
 *   fanIn     [{ file, specs }] the changed file that reaches the most specs, first
 *   truncated the hop limit that bound, or null
 */
const selectAffectedSpecs = ({ root = ROOT, changed, maxHops = Infinity }) => {
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  const sources = SOURCE_DIRS.flatMap((dir) => walk(root, dir));
  const sourceSet = new Set(sources);

  // Reverse edges: who imports this file. Built once, from the sources only - a spec is
  // a leaf, and walking back out of one is how a set becomes the whole tree.
  const importers = new Map();
  const importsOf = new Map();
  for (const file of sources) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const targets = specifiersOf(text)
      .map((spec) => resolveSpecifier(spec, file, exists))
      .filter((target) => target && sourceSet.has(target));
    importsOf.set(file, targets);
    for (const target of targets) {
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
    }
  }

  // Which specs reach the closure, and at what distance. Each spec's targets are
  // resolved once here and reused by the fan-in below, which is the only reason this is
  // not a single loop.
  const specFiles = SPEC_ROOTS.flatMap((root_) => walk(root, root_.dir, [], JAVASCRIPT_OR_TYPESCRIPT)).filter(IS_SPEC);
  const specTargets = new Map();
  // The text edge for `scripts/`. A spec that spawns a script imports nothing from it, so the
  // graph can never carry this edge and the spec that describes a script is invisible to a change
  // in it. Read from the same text the closure reads below rather than in a second pass: the tree
  // is 1441 spec files and 13.7 MB, and re-reading it costs 42ms on every push of every lane.
  const scriptPaths = changed.filter((file) => file.startsWith("scripts/"));
  // The map of files specs read as text (`tests/spec-text-reads.json`, kept honest by
  // tests/unit/spec-text-reads.spec.ts). The literal-includes edge below only ever reached
  // `scripts/`, and only when the spec spelled the path the way the diff did - so a spec that reads
  // the order-lifecycle job's source (#2810) or a workflow was invisible to a change in it, and a
  // path built at runtime matched nothing at all. The map names the readers for every changed file,
  // whatever directory it lives in.
  let readAsText = {};
  try {
    readAsText = JSON.parse(fs.readFileSync(path.join(root, "tests/spec-text-reads.json"), "utf8"));
  } catch {
    readAsText = {};
  }
  const mappedHits = new Map();
  for (const file of changed) {
    for (const spec of readAsText[file] ?? []) {
      if (!mappedHits.has(spec)) mappedHits.set(spec, []);
      mappedHits.get(spec).push(file);
    }
  }
  const textHits = new Map();
  for (const file of specFiles) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    specTargets.set(
      file,
      specifiersOf(text)
        .map((spec) => resolveSpecifier(spec, file, exists))
        .filter(Boolean),
    );
    if (scriptPaths.length > 0) {
      const named = scriptPaths.filter((script) => text.includes(script));
      if (named.length > 0) textHits.set(file, named);
    }
  }

  // A reader that is not a spec is a source file - a helper under `tests/helpers`, a module under
  // `apps/` or `packages/`. The closure starts from the changed files, so a helper that reads the
  // changed file is never in it, and its importers are never walked: they see the change through
  // the helper and no edge said so. Measured on `prisma/schema.prisma`, which
  // `tests/helpers/prisma-double.ts` reads: eight of that helper's twenty-six importers were
  // selected by nothing, `guarded-write-counts.spec.ts` and `prisma-double.spec.ts` among them. The
  // map already names the helper as a reader, so this is the one hop the graph was missing, and it
  // is one hop wide - the closure walks the helper's importers exactly as it walks any changed
  // source's.
  const readerSources = new Set();
  for (const file of changed) {
    for (const reader of readAsText[file] ?? []) {
      if (!IS_SPEC(reader) && sourceSet.has(reader)) readerSources.add(reader);
    }
  }

  // The closure: the changed files, then their importers, until nothing new arrives.
  const closure = new Map();
  const changedSources = changed.filter((file) => sourceSet.has(file));
  let frontier = [...changedSources, ...readerSources];
  for (const file of frontier) closure.set(file, 0);
  let truncated = null;
  for (let hops = 1; frontier.length > 0; hops++) {
    if (hops > maxHops) {
      truncated = { limit: maxHops, waiting: frontier.length };
      break;
    }
    const next = new Set();
    for (const file of frontier) {
      for (const importer of importers.get(file) ?? []) {
        if (!closure.has(importer)) next.add(importer);
      }
    }
    for (const file of next) closure.set(file, hops);
    frontier = [...next];
  }

  const specs = [];
  for (const file of specFiles) {
    const reasons = [];
    let hops = Infinity;
    if (changed.includes(file)) {
      reasons.push("changed");
      hops = 0;
    }
    for (const target of specTargets.get(file)) {
      if (closure.has(target)) hops = Math.min(hops, closure.get(target) + 1);
    }
    if (hops > 0 && hops !== Infinity) reasons.push(`closure(${hops})`);
    const textNamed = new Set([...(mappedHits.get(file) ?? []), ...(textHits.get(file) ?? [])]);
    for (const named of textNamed) reasons.push(`text(${named})`);
    const area = FILENAME_AREA.exec(path.posix.basename(file));
    if (area) reasons.push(`filename(${area[0].toLowerCase()})`);
    if (reasons.length > 0) specs.push({ file, reasons, hops: hops === Infinity ? null : hops });
  }

  // The fan-in, measured per changed file: how much of the spec tree that one file
  // reaches on its own. The largest is the line to read before trusting a big set, and
  // it is a measurement rather than a cap.
  const fanIn = changedSources
    .map((file) => {
      const own = new Set([file]);
      let frontier = [file];
      while (frontier.length > 0) {
        const next = [];
        for (const current of frontier) {
          for (const importer of importers.get(current) ?? []) {
            if (!own.has(importer)) {
              own.add(importer);
              next.push(importer);
            }
          }
        }
        frontier = next;
      }
      let reached = 0;
      for (const spec of specFiles) {
        if (specTargets.get(spec).some((target) => own.has(target))) reached += 1;
      }
      return { file, specs: reached };
    })
    .sort((a, b) => b.specs - a.specs);

  // `specFiles` is returned so a caller can hold the population against jest's own list rather than
  // against a count: a swap of one file for another keeps the count and changes the set.
  return {
    sources,
    closure,
    readerSources: [...readerSources],
    specs: specs.sort((a, b) => a.file.localeCompare(b.file)),
    fanIn,
    truncated,
    specCount: specFiles.length,
    specFiles,
  };
};

const git = (args) => {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new CannotRun(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
};

const changedPaths = ({ base, files }) => {
  if (files) {
    const rejected = files.filter((file) => !fs.existsSync(path.join(ROOT, file)));
    if (rejected.length > 0) {
      throw new CannotRun(`--files names ${rejected.length} path(s) that are not on disk: ${rejected.join(", ")}. Nothing was selected.`);
    }
    return files;
  }
  // Committed, working tree and untracked, the same three a lane's own diff has.
  const committed = git(["diff", "--name-only", "--diff-filter=d", `${base}...HEAD`]);
  const working = git(["diff", "--name-only", "--diff-filter=d", "HEAD"]);
  const untracked = git(["ls-files", "--others", "--exclude-standard"]);
  return [...new Set([...committed, ...working, ...untracked])].sort();
};

const report = ({ specs, closure, fanIn, truncated, specCount, sources, readerSources = [] }, { filesOnly, json }) => {
  if (filesOnly) {
    for (const spec of specs) console.log(spec.file);
    return;
  }
  if (json) {
    console.log(JSON.stringify({ specs, closure: [...closure.keys()], fanIn, truncated, specCount, sourceCount: sources.length }, null, 2));
    return;
  }
  const byClosure = specs.filter((spec) => spec.reasons.some((r) => r.startsWith("closure("))).length;
  const byText = specs.filter((spec) => spec.reasons.some((r) => r.startsWith("text("))).length;
  const byFilename = specs.filter((spec) => spec.reasons.some((r) => r.startsWith("filename("))).length;
  const byChanged = specs.filter((spec) => spec.reasons.includes("changed")).length;
  // The by-name arm matches each spec's own filename, so it selects the same set whatever
  // changed: a one-file YAML diff with no source in it reports the same by-name count as a
  // change to the refund module. Printed as one number beside the responsive arms, that reads
  // as coverage of a diff it never looked at, so the total is printed as the unique set and the
  // two populations are named apart. A spec can carry more than one reason, which is why the
  // reason counts are labelled as overlapping rather than summed.
  const responsive = specs.filter((spec) =>
    spec.reasons.some((r) => r.startsWith("closure(") || r.startsWith("text(") || r === "changed"),
  ).length;
  console.log(`selected ${specs.length} of ${specCount} specs (unique set; a spec can carry more than one reason, so the counts below do not add up to it)`);
  if (readerSources.length > 0) {
    console.log(
      `  walked as changed: ${readerSources.length} file(s) that read a changed file - ${readerSources.join(", ")}`,
    );
  }
  console.log(`  responds to this diff: ${responsive} (changed ${byChanged}, dependency ${byClosure}, text ${byText}; a spec with more than one is counted once above)`);
  console.log(`  fixed baseline by name: ${byFilename} - the filename area matches each spec's own name, so this count is the same for any change to this tree, including a diff with no source in it`);
  console.log(`  closure walked ${closure.size} of ${sources.length} sources`);
  for (const spec of specs) console.log(`  ${spec.file}  ${spec.reasons.join(" ")}`);
  if (specs.length === 0) console.log("  (nothing selected: no spec imports this change and no changed spec matches the filename area)");
  const hub = fanIn[0];
  if (hub && specs.length > 0) {
    const share = Math.round((hub.specs / specCount) * 100);
    console.log(
      `largest fan-in: ${hub.file} reaches ${hub.specs} of ${specCount} specs (${share}%)${share >= 50 ? " - that is most of the tree, so read this set before trusting it" : ""}`,
    );
  }
  if (truncated) {
    console.log(
      `hop limit ${truncated.limit} reached: ${truncated.waiting} importer(s) were left at the boundary and the closure is cut there, so this set is smaller than the change's reach`,
    );
  }
};

const main = (argv) => {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const base = value("--base") || "origin/master";
  const files = value("--files") ? value("--files").split(",").map((f) => f.trim()).filter(Boolean) : null;
  const maxHops = value("--max-hops") ? Number(value("--max-hops")) : Infinity;
  if (Number.isNaN(maxHops) || maxHops < 0) throw new CannotRun(`--max-hops must be a number of hops, not "${value("--max-hops")}"`);
  const changed = changedPaths({ base, files });
  report(selectAffectedSpecs({ changed, maxHops }), { filesOnly: argv.includes("--files-only"), json: argv.includes("--json") });
  return 0;
};

module.exports = { selectAffectedSpecs, resolveSpecifier, specifiersOf, FILENAME_AREA, changedPaths, IS_SPEC, report };

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    if (error instanceof CannotRun) {
      console.error(`select-affected-specs: ${error.message}`);
      process.exit(2);
    }
    throw error;
  }
}
