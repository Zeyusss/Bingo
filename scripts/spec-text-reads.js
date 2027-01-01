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
 * A map of entries cannot say "this read resolved to nothing": a site that produced no entry and a
 * site that was never matched look the same, and that difference is the whole instrument. So the scan
 * also records the sites it could not resolve - by file and by reason - in
 * `tests/spec-text-reads-blind.json`, and `--check` fails when that record and the tree disagree in
 * either direction. A file with three runtime-built paths says so; a file that starts holding one is
 * a diff someone has to accept.
 *
 * What that record counts, and what it does not. It describes the specs' own reads. A spec that
 * carries the shape of a read inside a string literal - a fixture handed to a parser, a case whose
 * input is source text - is not reading that file, and the occurrence is recorded as
 * `inside-a-string` rather than resolved. The same holds for a template, a regex literal and a
 * comment: the record names the kind, because `blankedRanges` reports it and a record that says
 * `inside-a-string` about a comment is the same confidently-wrong answer this row is about. The
 * scanner can see the literal and cannot tell what the text is for, so it says that instead of
 * counting a fixture as a read: `tests/unit/test-repo-paths.spec.ts` carries nine such shapes, and
 * before this they were nine blind sites in a record about a file nobody was reading.
 * `blankedRanges` in scripts/lib/strip-comments.js is the one answer to "is this character inside
 * blanked text", so this pass and check-test-repo-paths.js ask it the same way rather than each
 * deciding for itself.
 *
 * Usage:
 *   node scripts/spec-text-reads.js            print the map the tree currently produces
 *   node scripts/spec-text-reads.js --write    rewrite tests/spec-text-reads.json from the tree
 *   node scripts/spec-text-reads.js --check    exit 1 if the map and the tree disagree
 *   node scripts/spec-text-reads.js --blind    print the read sites nothing can resolve, by file and reason
 *   node scripts/spec-text-reads.js --changed <path> [<path>...]
 *                                              print the specs to run for those changed files
 *
 * Every mode that judges an entry, and `--write`, first asks how many spec files this checkout
 * tracks and refuses when the walk read fewer than that. A checkout a time limit cut short at 2273
 * of 3274 files reported 264 problems once, every one of them a record entry whose spec the
 * fragment could not see - indistinguishable from real staleness, and one step from being reported
 * as a defect that did not exist. The refusal happens before any entry is judged, and every verdict
 * line carries the count on the same line as the verdict so a reader never has to compare two runs
 * to learn what the tree was. `--root <dir>` points the whole instrument at another tree, which is
 * how a case drives it against a fixture that is deliberately short.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { blankedRanges } = require("./lib/strip-comments.js");

const ROOT = path.resolve(__dirname, "..");
const MAP_PATH = path.join(ROOT, "tests", "spec-text-reads.json");
const BLIND_PATH = path.join(ROOT, "tests", "spec-text-reads-blind.json");
const SCAN_DIRS = ["tests"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "coverage", ".git"]);
const SPEC_FILE = /\.(ts|tsx|mjs|js)$/;
const contextCache = new Map();
// How many names deep a path is followed. Named so a case can lower it and show what it costs: the
// tree holds a read reached through seven names, which is why this is not the four the first version
// of this scan assumed a chain could be.
const DEPTH = 8;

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

/** Root-relative posix path, or null when the candidate is outside the root. */
const rel = (p, root = ROOT) => {
  const r = path.relative(root, p);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
  return r.split(path.sep).join("/");
};

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The line a character index falls on, so a blind site can be pointed at. */
const lineAt = (source, index) => source.slice(0, index).split("\n").length;

/**
 * Every `const|let|var NAME = <expression>` in a file, cut at the first semicolon outside a bracket.
 *
 * A name can be declared more than once in one file without being reassigned - two `const file = ...`
 * in two `it()` bodies are two bindings - so a name keeps every declaration it has and a read that
 * uses it resolves to all of them. Keeping only the last was dropping the earlier block's path.
 */
const constantsOf = (source) => {
  const found = new Map();
  for (const match of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*/g)) {
    const rest = source.slice(match.index + match[0].length, match.index + match[0].length + 400);
    let depth = 0;
    let end = rest.length;
    for (let i = 0; i < rest.length; i++) {
      const char = rest[i];
      if ("([{".includes(char)) depth++;
      else if (")]}".includes(char)) depth--;
      else if (char === ";" && depth <= 0) { end = i; break; }
    }
    const expression = rest.slice(0, end);
    found.set(match[1], [...(found.get(match[1]) ?? []), expression]);
  }
  return found;
};

/**
 * Names whose binding is reassigned after its declaration.
 *
 * `let Q = "a.txt"; Q = "b.txt"; readFileSync(Q)` used to resolve to `a.txt` - the declaration's
 * value, recorded with the confidence of a resolved read and dropping the one the file is actually
 * read through. A wrong entry is quieter than a missing one: it selects a spec that does not read the
 * changed file and leaves the spec that does unselectable. So a name that is reassigned is not
 * followed at all, and the site is recorded as blind instead.
 *
 * Only a bare `NAME = ...` counts. A second `const NAME = ...` is a second binding in another scope
 * (one file cannot declare the same const twice in one scope), and counting declarations refused six
 * real paths in this tree - five of them two `const file = "<literal>"` in two `it()` bodies. A
 * refusal that throws away a correct answer is its own defect, so the refusal is narrowed to the
 * shape it is for.
 */
const assignedTwice = (source) => {
  const names = new Set();
  for (const match of source.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*=(?![=>])/g)) {
    const name = match[1];
    const nameAt = match.index + match[0].lastIndexOf(name);
    if (/(?:const|let|var)\s*$/.test(source.slice(0, nameAt))) continue;
    names.add(name);
  }
  return names;
};

/**
 * Every `readFileSync(...)` site, with its argument taken to the matching parenthesis.
 *
 * The argument used to be a lazy `[\s\S]{0,200}?` followed by a class of terminators, and both halves
 * were wrong. `[,;)]` decides where a call ends by looking at what comes after it, so every fix is
 * another guess about the next character: a read followed by `.toString()`, a read in a ternary, a
 * read inside `${}` inside a template. And the guess fails in both directions - a read whose
 * terminator was `}` or `]` was never matched, and when the class matched the wrong place the
 * argument ran forward into the next statement. Walking the argument asks the question the grammar
 * actually answers: where does this call's argument end.
 *
 * Quoted text is skipped before anything is counted, so a `)` inside a string literal cannot end the
 * call: `readFileSync(join("a)b", p), "utf8")` is one argument, and a counter that closes at the
 * first `)` records `join("a` as the path - the same confidently-wrong shape as the reassignment,
 * only in the other direction. A backtick is skipped whole, which covers its `${...}` with it.
 */
const readSites = (source, ranges = blankedRanges(source)) => {
  const sites = [];
  const blankedAt = (at) => ranges.find((range) => at >= range.start && at < range.end)?.kind ?? null;
  for (const match of source.matchAll(/\breadFileSync\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let quote = null;
    let close = -1;
    for (let i = open; i < source.length; i += 1) {
      const char = source[i];
      if (quote) {
        if (char === "\\") i += 1;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") { quote = char; continue; }
      if (char === "(" || char === "[" || char === "{") { depth += 1; continue; }
      if (char === ")" || char === "]" || char === "}") {
        depth -= 1;
        if (depth === 0) { if (char === ")") close = i; break; }
      }
    }
    sites.push({
      argument: close === -1 ? source.slice(open + 1, open + 200) : source.slice(open + 1, close),
      line: lineAt(source, match.index),
      closed: close !== -1,
      // A `readFileSync(` that starts inside a blanked range is text this spec carries, not a read
      // it makes: a fixture string, a template, a regex literal or a comment. The kind is kept
      // rather than flattened, because `blankedRanges` can say which one it is and a record that
      // says `inside-a-string` about a comment would be the same confidently-wrong answer the row
      // is about. Resolving one of these is how a fixture's own words became entries in a record
      // about the spec's reads.
      blanked: blankedAt(match.index),
    });
  }
  return sites;
};

/**
 * The local read helpers: `const read = (p) => readFileSync(join(__dirname, "..", "..", p), "utf8")`.
 * A call site that passes a literal is resolved by putting that literal where the parameter was.
 */
const readHelpersOf = (source) => {
  const helpers = [];
  const definitions = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*\(([^)]*)\)\s*=>|function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g;
  for (const match of source.matchAll(definitions)) {
    const name = match[1] ?? match[3];
    const parameters = (match[2] ?? match[4] ?? "")
      .split(",")
      .map((entry) => entry.split(":")[0].trim())
      .filter(Boolean);
    if (!name || parameters.length === 0) continue;
    const bodyStart = match.index + match[0].length;
    const body = source.slice(bodyStart, bodyStart + 600);
    const read = readSites(body)[0];
    if (!read) continue;
    const used = parameters.find((parameter) => new RegExp(`(^|[^\\w$.])${escapeRe(parameter)}([^\\w$]|$)`).test(read.argument));
    if (!used) continue;
    helpers.push({ name, parameter: used, argument: read.argument });
  }
  return helpers;
};

const callTargetsOf = (specAbs, source, helper, root = ROOT) => {
  const found = new Set();
  for (const call of source.matchAll(new RegExp(`(^|[^\\w$.])${escapeRe(helper.name)}\\(\\s*(["'\`])([^"'\`$\\n]+)\\2`, "g"))) {
    const substituted = helper.argument.replace(new RegExp(`(^|[^\\w$.])${escapeRe(helper.parameter)}([^\\w$]|$)`, "g"), `$1"${call[3]}"$2`);
    for (const target of targetsOf(specAbs, substituted, source, 2, root)) found.add(target);
  }
  return found;
};

/**
 * The files one read site names.
 *
 * Only string literals are read, and a literal counts only when it resolves to a file that exists -
 * which is what separates a path from `"utf8"`, `"en"`, or a fragment of a message. Two bases are
 * tried because both spellings are in the tree: relative to the spec (`../../scripts/x.mjs`) and
 * relative to the root (`scripts/x.mjs`).
 *
 * A path written down once and used by name is still a path somebody wrote down. Half the reads this
 * scanner could not resolve are of the shape `const PAGE = path.join(__dirname, "..", "..",
 * "apps/x/page.tsx")` then `readFileSync(PAGE)`, and a quarter more build it in a local helper
 * called with a literal (`read("apps/x/page.tsx")`). Both are the same resolution applied to an
 * expression this function used to ignore, and neither needs a line written in the spec.
 *
 * The declarations and the reassigned names are computed once per file and shared down the
 * recursion: recomputing them per name per level is what made a first version of this take minutes,
 * and a name declared five times (five `const out = ...` in five `it()` bodies) turns that into a
 * fan-out rather than a chain.
 */
const contextOf = (source, root) => {
  const key = `${root}\u0000${source}`;
  const cached = contextCache.get(key);
  if (cached) return cached;
  const context = { source, root, constants: constantsOf(source), reassigned: assignedTwice(source) };
  if (contextCache.size > 64) contextCache.clear();
  contextCache.set(key, context);
  return context;
};

const resolveTargets = (specAbs, argument, context, depth, seen) => {
  const found = new Set();
  for (const m of argument.matchAll(/["'`]([^"'`$\n]+)["'`]/g)) {
    const literal = m[1];
    if (!literal.trim() || literal.includes("\n")) continue;
    for (const base of [path.dirname(specAbs), context.root]) {
      const resolved = path.resolve(base, literal);
      if (!isFile(resolved)) continue;
      const r = rel(resolved, context.root);
      // A path into `node_modules` is not a file of this tree: nothing in a diff moves it, and a map
      // entry for it would be noise the day a dependency's layout changes.
      if (r && !r.split("/").includes("node_modules")) found.add(r);
    }
  }
  // A path joined out of literals is one path, not a handful of fragments. The loop above reads each
  // quoted segment on its own, so `path.join(__dirname, "..", "..", "tests", "ui", "ui.mjs")`
  // resolves nothing: "ui.mjs" alone is a file from neither the spec's directory nor the root, and the
  // site was recorded as blind while every segment of it was written down. Composing them is one fold
  // past that loop and the only one this resolver can make without guessing - a segment that is a name
  // or a call stops the composition, because a partial path is a wrong path dressed as a resolved one.
  for (const call of argument.matchAll(/(?:\bpath\s*\.\s*)?\bjoin\s*\(([^()]*)\)/g)) {
    const segments = call[1].split(",").map((segment) => segment.trim()).filter(Boolean);
    if (segments.length < 2) continue;
    const parts = [];
    let anchored = false;
    let composable = true;
    for (const [index, segment] of segments.entries()) {
      const quoted = /^(["'`])([^"'`$\n]*)\1$/.exec(segment);
      if (quoted) {
        parts.push(quoted[2]);
        continue;
      }
      // `__dirname` anchors the join at the spec's own directory, and only as the first segment: a
      // join that puts it later is joining two different things and is not this shape.
      if (index === 0 && (segment === "__dirname" || segment === "import.meta.dirname")) {
        anchored = true;
        continue;
      }
      composable = false;
      break;
    }
    if (!composable || parts.length === 0) continue;
    for (const base of anchored ? [path.dirname(specAbs)] : [path.dirname(specAbs), context.root]) {
      const resolved = path.resolve(base, ...parts);
      if (!isFile(resolved)) continue;
      const r = rel(resolved, context.root);
      if (r && !r.split("/").includes("node_modules")) found.add(r);
    }
  }
  if (depth === 0) return [...found];
  for (const [name, expressions] of context.constants) {
    // A name whose binding is reassigned is not followed: its declaration holds one of two values,
    // and recording that one would be a confident wrong answer rather than a missing one.
    if (context.reassigned.has(name)) continue;
    if (!new RegExp(`(^|[^\\w$.])${escapeRe(name)}([^\\w$]|$)`).test(argument)) continue;
    for (const expression of expressions) {
      if (seen.has(expression)) continue;
      seen.add(expression);
      for (const target of resolveTargets(specAbs, expression, context, depth - 1, seen)) found.add(target);
    }
  }
  return [...found];
};

const targetsOf = (specAbs, argument, source = "", depth = DEPTH, root = ROOT) =>
  source
    ? resolveTargets(specAbs, argument, contextOf(source, root), depth, new Set([argument]))
    : resolveTargets(specAbs, argument, { source: "", root, constants: new Map(), reassigned: new Set() }, depth, new Set([argument]));

/**
 * What one read site resolves to, and why it resolved to nothing.
 *
 * The reason matters more than the count: a site that is `built-at-runtime` is a shape no static
 * resolver can read, while one that is `assigned-more-than-once` or `name-followed-to-nothing` is a
 * shape this pass claims to handle and did not. Recording the first as blind would be noise; not
 * recording the second is the silence the reviewer refused.
 */
const resolveRead = (specAbs, argument, source, root = ROOT) => {
  const targets = targetsOf(specAbs, argument, source, DEPTH, root);
  if (targets.length > 0) return { targets, why: null };
  const names = [...constantsOf(source).keys()].filter((name) =>
    new RegExp(`(^|[^\\w$.])${escapeRe(name)}([^\\w$]|$)`).test(argument),
  );
  if (names.some((name) => assignedTwice(source).has(name))) return { targets, why: "assigned-more-than-once" };
  if (names.length > 0) return { targets, why: "name-followed-to-nothing" };
  if (/["'`][^"'`$\n]*\.[A-Za-z0-9]+["'`]/.test(argument)) return { targets, why: "literal-names-no-file" };
  return { targets, why: "built-at-runtime" };
};

/** The read sites this pass cannot resolve, and the map it can. */
const scanWithBlind = (root = ROOT) => {
  const map = {};
  const blind = [];
  const vanished = [];
  const unreadable = [];
  const walkAll = () => {
    const found = [];
    for (const dir of SCAN_DIRS) {
      const abs = path.join(root, dir);
      if (fs.existsSync(abs)) walk(abs, found);
    }
    return found;
  };
  let files = walkAll();
  let relisted = false;
  for (let index = 0; index < files.length; index += 1) {
    const specAbs = files[index];
    let source;
    try {
      source = fs.readFileSync(specAbs, "utf8");
    } catch (error) {
      // A walk lists a tree other things are writing: the unit suite's own specs create throwaway
      // files under `tests/` and remove them in a `finally`, so a listing can outlive its file, and
      // this read used to exit the whole check with ENOENT when that happened - green on the writer's
      // spec alone, red in a full run depending on where the two landed.
      //
      // One re-list, not a blanket skip. A file that is in the fresh listing is still there and still
      // cannot be read, which no race explains - a permissions problem, a file a bad merge left
      // broken - and that is a red a person can act on rather than a hole in the check. Only a file
      // the re-list no longer names is one that vanished between the two, and skipping that is the
      // whole point.
      if (!relisted) {
        relisted = true;
        const stale = files;
        files = walkAll();
        for (const path of stale) if (!files.includes(path)) vanished.push(`${rel(path, root)} (${error && error.code ? error.code : "unreadable"})`);
        // The fresh listing is the walk now, so nothing read from the stale one counts.
        for (const key of Object.keys(map)) delete map[key];
        blind.length = 0;
        index = -1;
        continue;
      }
      unreadable.push(`${rel(specAbs, root)} (${error && error.code ? error.code : "unreadable"})`);
      continue;
    }
    const spec = rel(specAbs, root);
    for (const site of readSites(source)) {
      if (site.blanked) {
        blind.push({
          file: spec,
          line: site.line,
          why: site.blanked === "string" || site.blanked === "template" ? "inside-a-string" : `inside-a-${site.blanked}`,
          closed: site.closed,
          argument: site.argument.replace(/\s+/g, " ").trim().slice(0, 120),
        });
        continue;
      }
      const { targets, why } = resolveRead(specAbs, site.argument, source, root);
      if (why) {
        blind.push({
          file: spec,
          line: site.line,
          why,
          closed: site.closed,
          argument: site.argument.replace(/\s+/g, " ").trim().slice(0, 120),
        });
      }
      for (const target of targets) (map[target] = map[target] || new Set()).add(spec);
    }
    for (const helper of readHelpersOf(source)) {
      for (const target of callTargetsOf(specAbs, source, helper, root)) {
        (map[target] = map[target] || new Set()).add(spec);
      }
    }
  }
  const out = {};
  for (const key of Object.keys(map).sort()) out[key] = [...map[key]].sort();
  return { map: out, blind, vanished, unreadable, specFiles: files.length };
};

/** Every spec -> file read in the tree, as { file: [specs...] }. */
const scan = (root = ROOT) => scanWithBlind(root).map;

/** What the map and the tree disagree about, in both directions. */
const compare = (recorded, found) => {
  const missing = Object.keys(found).filter((file) => !(file in recorded));
  const stale = Object.keys(recorded).filter((file) => !(file in found));
  const changedReaders = Object.keys(found)
    .filter((file) => file in recorded)
    .filter((file) => recorded[file].join("\n") !== found[file].join("\n"));
  return { missing, stale, changedReaders };
};

const mapPathOf = (root = ROOT) => path.join(root, "tests", "spec-text-reads.json");
const blindPathOf = (root = ROOT) => path.join(root, "tests", "spec-text-reads-blind.json");
const readMap = (root = ROOT) => JSON.parse(fs.readFileSync(mapPathOf(root), "utf8"));

/**
 * The read sites no static pass can resolve, as `{ file: { why: count } }`.
 *
 * This is the half the map could not express and the reviewer refused it for. The map only has
 * entries, so a read site that resolved to nothing was indistinguishable from a site that was never
 * there: `readFileSync(PAGE)` where `PAGE` is a chain of four constants produced no entry and no
 * PROBLEM line, and a read whose argument the old terminator class missed was not "unresolved", it
 * was invisible. Counting them by file and reason makes the two states different - a file with three
 * runtime-built paths says so, and a file that starts holding one reds until someone records it.
 *
 * Counts by file rather than lines: a line number moves whenever anything above it is edited, and a
 * record that churns on every unrelated edit is a record people stop reading. What the count keeps is
 * the thing that matters - this file, this reason, this many sites.
 */
const blindRecord = (blind) => {
  const counted = {};
  for (const entry of blind) {
    counted[entry.file] = counted[entry.file] || {};
    counted[entry.file][entry.why] = (counted[entry.file][entry.why] ?? 0) + 1;
  }
  const out = {};
  for (const file of Object.keys(counted).sort()) {
    out[file] = {};
    for (const why of Object.keys(counted[file]).sort()) out[file][why] = counted[file][why];
  }
  return out;
};

/** Where the recorded blind sites and the tree's differ, in both directions. */
const compareBlind = (recorded, found) => {
  const problems = [];
  const files = new Set([...Object.keys(recorded || {}), ...Object.keys(found || {})]);
  for (const file of [...files].sort()) {
    const whys = new Set([...Object.keys(recorded?.[file] ?? {}), ...Object.keys(found?.[file] ?? {})]);
    for (const why of [...whys].sort()) {
      const was = recorded?.[file]?.[why] ?? 0;
      const now = found?.[file]?.[why] ?? 0;
      if (was !== now) problems.push({ file, why, recorded: was, found: now });
    }
  }
  return problems;
};

const readBlind = (root = ROOT) =>
  fs.existsSync(blindPathOf(root)) ? JSON.parse(fs.readFileSync(blindPathOf(root), "utf8")) : {};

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

/**
 * How many spec files the checkout says it holds.
 *
 * The walk can only count what is on disk. `git ls-files` is the checkout's own statement of what
 * should be, and the two disagreeing in the short direction is the only evidence a fragment gives:
 * a checkout cut short at 2273 of 3274 files has an index that still names all 3274.
 */
const trackedSpecCount = (root = ROOT) => {
  const listing = execFileSync("git", ["ls-files", "-z", "--", ...SCAN_DIRS], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return listing
    .split("\0")
    .filter(Boolean)
    .filter((file) => SPEC_FILE.test(file))
    .filter((file) => !file.split("/").some((segment) => SKIP_DIRS.has(segment))).length;
};

/**
 * The fence in front of every judgement, and in front of `--write`.
 *
 * Why it exists: a `--check` on a checkout a time limit had cut short at 2273 of 3274 files reported
 * 264 problems, and every one was a record entry whose spec that fragment could not see. That output
 * is indistinguishable from real staleness - 264 problems, each naming a specific entry and a
 * specific missing spec - so a reader with less discipline than the one who found it writes "the
 * record has rotted". The reverse costs more: a reader who learns that 264 can mean nothing learns to
 * discount the number, and the first real 264 is discounted with it.
 *
 * So the count is compared to the checkout BEFORE an entry is judged, and a short tree refuses with
 * its two numbers rather than a problem list. `--write` is fenced by the same rule for the same
 * reason: regenerating the map from a fragment would replace the record with one written from the
 * files that happened to arrive.
 *
 * A tree with MORE spec files on disk than the index names is not refused: an untracked spec is a
 * normal state on the way to a commit, and it cannot make an entry look stale.
 */
const preflight = (root = ROOT, walked = 0) => {
  let tracked;
  try {
    tracked = trackedSpecCount(root);
  } catch (error) {
    return {
      ok: false,
      code: 2,
      message:
        `spec-text-reads: refused before judging any entry - git could not say which spec files this checkout ` +
        `tracks (${String(error?.message ?? error).trim()}), so a tree a checkout cut short cannot be told from a ` +
        `complete one. Nothing was judged.`,
    };
  }
  if (walked < tracked) {
    return {
      ok: false,
      code: 2,
      message:
        `spec-text-reads: refused before judging any entry - the walk read ${walked} of the ${tracked} spec file(s) ` +
        `this checkout tracks, so this tree is a fragment of the one it was asked about and every entry whose spec ` +
        `it cannot see would read as stale. Nothing was judged: a short checkout is not staleness. Re-run on a ` +
        `complete checkout.`,
    };
  }
  return { ok: true, walked, tracked };
};

/** What a walk found that it could not use, said once, in the mode that asked for it. */
const reportScan = (vanished, unreadable) => {
  if (vanished.length > 0) {
    // Not a failure: the file was in the listing and is not in the tree by the time it was re-listed,
    // which is what a throwaway written and removed by a spec looks like from here.
    console.error(
      `spec-text-reads: ${vanished.length} spec file(s) left the tree between the listing and the read and are not in the map: ${vanished.join(", ")}`,
    );
  }
  if (unreadable.length > 0) {
    // A failure, and the arm that keeps this guard from being one that cannot fail: the re-list still
    // names these, so they are on disk and cannot be read, which no race explains.
    console.error(
      `spec-text-reads: ${unreadable.length} spec file(s) are still in the tree and cannot be read: ${unreadable.join(", ")} - the map would be written without them, so this run stops instead`,
    );
  }
  return unreadable.length === 0;
};

const main = (argv) => {
  const rootAt = argv.indexOf("--root");
  const root = rootAt === -1 ? ROOT : path.resolve(argv[rootAt + 1] ?? ROOT);
  if (argv.includes("--write")) {
    const refusal = writeRefusal(process.env);
    if (refusal) {
      console.error(refusal);
      return 2;
    }
    const { map: found, blind, vanished, unreadable, specFiles } = scanWithBlind(root);
    if (!reportScan(vanished, unreadable)) return 2;
    // The same fence as `--check`, for a worse consequence: a map regenerated from a fragment
    // replaces the record with one written from the files that happened to arrive.
    const fence = preflight(root, specFiles);
    if (!fence.ok) {
      console.error(fence.message);
      return fence.code;
    }
    const blindNow = blindRecord(blind);
    fs.writeFileSync(mapPathOf(root), JSON.stringify(found, null, 2) + "\n");
    fs.writeFileSync(blindPathOf(root), JSON.stringify(blindNow, null, 2) + "\n");
    console.log(
      `spec-text-reads: wrote ${Object.keys(found).length} file(s) to ${path.relative(root, mapPathOf(root))} from ` +
        `${fence.walked} of ${fence.tracked} spec file(s) read, and ${blind.length} unresolved site(s) in ` +
        `${Object.keys(blindNow).length} file(s) to ${path.relative(root, blindPathOf(root))}`,
    );
    return 0;
  }
  const changedAt = argv.indexOf("--changed");
  if (changedAt !== -1) {
    const changed = argv.slice(changedAt + 1).filter((a) => !a.startsWith("--"));
    if (changed.length === 0) {
      console.error("spec-text-reads: --changed needs at least one path");
      return 1;
    }
    const map = readMap(root);
    const specs = specsFor(map, changed.map((c) => c.split(path.sep).join("/")));
    if (specs.length === 0) {
      console.log("spec-text-reads: no spec reads any of those files as text");
      return 0;
    }
    for (const spec of specs) console.log(spec);
    return 0;
  }
  const { map: found, blind, vanished, unreadable, specFiles } = scanWithBlind(root);
  const readable = reportScan(vanished, unreadable);
  if (!readable) return 1;
  if (argv.includes("--blind")) {
    console.log(JSON.stringify(blindRecord(blind), null, 2));
    return 0;
  }
  if (argv.includes("--check")) {
    // Before an entry is judged: a fragment of a tree is not a stale record.
    const fence = preflight(root, specFiles);
    if (!fence.ok) {
      console.error(fence.message);
      return fence.code;
    }
    const recorded = fs.existsSync(mapPathOf(root)) ? readMap(root) : {};
    const { missing, stale, changedReaders } = compare(recorded, found);
    const blindNow = blindRecord(blind);
    const blindDiff = compareBlind(readBlind(root), blindNow);
    const problems = missing.length + stale.length + changedReaders.length + blindDiff.length;
    if (problems === 0) {
      console.log(
        `spec-text-reads: ${fence.walked} of ${fence.tracked} spec file(s) walked, the map agrees; ` +
          `${Object.keys(found).length} file(s) read as text, ` +
          `${blind.length} read site(s) in ${Object.keys(blindNow).length} file(s) resolve to nothing, all recorded`,
      );
      return 0;
    }
    console.log(
      `spec-text-reads: ${fence.walked} of ${fence.tracked} spec file(s) walked, ${problems} problem(s) found in the tree that count describes`,
    );
    for (const file of missing) console.log(`PROBLEM not in the map: ${file} - read by ${found[file].join(", ")}`);
    for (const file of stale) console.log(`PROBLEM stale entry: ${file} - no spec reads it any more`);
    for (const file of changedReaders)
      console.log(`PROBLEM readers changed: ${file} - map says ${recorded[file].join(", ")}, tree says ${found[file].join(", ")}`);
    for (const problem of blindDiff)
      console.log(
        `PROBLEM blind sites changed: ${problem.file} (${problem.why}) - record says ${problem.recorded}, tree says ${problem.found}`,
      );
    console.log("spec-text-reads: run `node scripts/spec-text-reads.js --write` after checking the diff");
    return 1;
  }
  console.log(JSON.stringify(found, null, 2));
  return 0;
};

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = {
  scan,
  scanWithBlind,
  blindRecord,
  compareBlind,
  resolveRead,
  readSites,
  compare,
  specsFor,
  targetsOf,
  preflight,
  trackedSpecCount,
  writeRefusal,
  MAP_PATH,
  BLIND_PATH,
};
