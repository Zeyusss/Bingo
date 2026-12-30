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
 * Declared exceptions are named here with their reason, and there are two: a path that is the label
 * an in-memory source is parsed under rather than a file any case reads, and a path a case passes
 * knowing it is absent, to prove the selector refuses it. An exception is a reason, not a list.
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
/** The spans of `name(...)` calls on the line, so a literal can be attributed to the call it is in. */
const callSpans = (line, name) => {
  const spans = [];
  const opening = new RegExp(`\\b${name}\\s*\\(`, "g");
  let match;
  while ((match = opening.exec(line))) {
    if (insideString(line, match.index)) continue;
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let quote = null;
    let close = -1;
    for (let i = open; i < line.length; i += 1) {
      const char = line[i];
      if (quote) { if (char === quote) quote = null; continue; }
      if (char === '"' || char === "'" || char === "`") { quote = char; continue; }
      if (char === "(") depth += 1;
      else if (char === ")") { depth -= 1; if (depth === 0) { close = i; break; } }
    }
    spans.push({ start: open, end: close });
  }
  return spans;
};

/** Whether an index on the line sits inside a quoted string, so a `join(` written in prose or in a
 * fixture string is not read as a call. The guard's own spec carries example lines, and without this
 * the examples themselves would be unparseable sites in the tree. */
const insideString = (line, index) => {
  let quote = null;
  for (let i = 0; i < index; i += 1) {
    const char = line[i];
    if (quote) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === "`") {
      quote = char;
    }
  }
  return quote !== null;
};

const joinArguments = (line) => {
  const calls = [];
  const opening = /\bjoin\s*\(/g;
  let match;
  while ((match = opening.exec(line))) {
    if (insideString(line, match.index)) continue;
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let quote = null;
    let close = -1;
    for (let i = open; i < line.length; i += 1) {
      const char = line[i];
      if (quote) { if (char === quote) quote = null; continue; }
      if (char === '"' || char === "'" || char === "`") { quote = char; continue; }
      if (char === "(") depth += 1;
      else if (char === ")") { depth -= 1; if (depth === 0) { close = i; break; } }
    }
    calls.push({ args: close === -1 ? null : line.slice(open + 1, close), start: open, end: close });
  }
  return calls;
};

/**
 * What one line says, and whether this pass can say it.
 *
 * A shape the pass cannot parse is refused rather than skipped: a guard that learns one more shape
 * and stays silent on the next one is the defect one grammar down. Two shapes refuse today - a
 * `join(` whose arguments do not close on this line, and a `join(` carrying a template with an
 * interpolation - because in both the pass would otherwise read a prefix of a path and report a
 * clean verdict over the rest of it.
 */
const classifyLine = (line) => {
  const claims = [];
  if (!/\bjoin\s*\(/.test(line)) return { claims, unreadable: null };
  // A tree join starts from a root the file resolved from the repo. `join(root, ...)` on a
  // mkdtemp directory is a fixture being written, not a path being read.
  if (!ROOT_CONSTANTS.some((constant) => line.includes(constant))) return { claims, unreadable: null };
  const calls = joinArguments(line);
  if (calls.some((call) => call.args === null)) {
    return { claims, unreadable: "a join( whose arguments do not close on this line, so this pass cannot say what it reads" };
  }
  if (calls.some((call) => call.args.includes("${"))) {
    return { claims, unreadable: "a join( carrying a template with an interpolation, so the path is not a literal this pass can resolve" };
  }
  for (const call of calls) {
    // The literals of this call, and only this call: a line that also asserts on a path - the
    // phantom this cut is named for - is not a line that reads it.
    const segments = [...call.args.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((match) => match[1] ?? match[2] ?? "");
    const kept = segments.filter((segment) => segment !== "" && !segment.startsWith(".."));
    for (let start = 0; start < kept.length; start += 1) {
      const joined = kept.slice(start).join("/").replace(/\/+/g, "/");
      if (SOURCE_DIRS.includes(joined.split("/")[0]) && EXTENSIONS.has(path.extname(joined))) claims.push(joined);
    }
  }
  return { claims, unreadable: null };
};

const segmentClaims = (line) => classifyLine(line).claims;

/**
 * The paths a line's literals claim.
 *
 * A literal claims a path when it sits inside a call that reads: a `join(` whose arguments name the
 * repo root, a same-file helper that joins from one, a read call itself - or, failing all three, when
 * the line names the root at all. That last fallback is what covers a path handed to a spawn or an
 * object a helper reads, and it is why a literal inside an assertion is excluded from it: a case
 * that reads one file and asserts on another names the asserted one without reading it.
 */
const literalClaims = (line, file, helpers = [], lists = []) => {
  const claims = [];
  const joins = joinArguments(line);
  const literal = /"([^"\n]*)"|'([^'\n]*)'/g;
  let match;
  while ((match = literal.exec(line))) {
    const value = match[1] ?? match[2] ?? "";
    const repoPath = repoPathOf(value, file);
    if (!repoPath) continue;
    const inJoin = joins.some(
      (call) => call.end !== -1 && match.index > call.start && match.index < call.end && ROOT_CONSTANTS.some((constant) => call.args.includes(constant)),
    );
    const inHelper = [...helpers].some((helper) => callSpans(line, helper).some((span) => span.end !== -1 && match.index > span.start && match.index < span.end));
    const inRead = ["readFileSync", "readFile"].some((name) =>
      callSpans(line, name).some(
        (span) => span.end !== -1 && match.index > span.start && match.index < span.end && ROOT_CONSTANTS.some((constant) => line.slice(span.start, span.end).includes(constant)),
      ),
    );
    // An assertion is `expect(...)`/`assert(...)` and the matcher chained after it - `.toContain(`
    // and its siblings. The matcher is a call of its own, outside `expect`'s parentheses, so both
    // have to be excluded or the phantom simply moves one call to the right.
    const matcherOpen = /\.to[A-Za-z0-9_$]+\s*\(/g;
    let matcher = null;
    let inMatcher = false;
    while ((matcher = matcherOpen.exec(line))) {
      const open = matcher.index + matcher[0].length - 1;
      let depth = 0;
      let quote = null;
      let close = -1;
      for (let i = open; i < line.length; i += 1) {
        const char = line[i];
        if (quote) { if (char === quote) quote = null; continue; }
        if (char === '"' || char === "'" || char === "`") { quote = char; continue; }
        if (char === "(") depth += 1;
        else if (char === ")") { depth -= 1; if (depth === 0) { close = i; break; } }
      }
      if (close !== -1 && match.index > open && match.index < close) { inMatcher = true; break; }
    }
    const inAssertion =
      inMatcher ||
      ["expect", "assert"].some((name) =>
        callSpans(line, name).some((span) => span.end !== -1 && match.index > span.start && match.index < span.end),
      );
    const lineWide = ROOT_CONSTANTS.some((constant) => line.includes(constant)) && !inAssertion;
    if (inJoin || inHelper || inRead || lineWide || lists.some((list) => list.includes(value))) claims.push(repoPath);
  }
  return claims;
};



/**
 * The shapes this pass cannot parse, declared one by one with the reason.
 *
 * A `join(` carrying a template with an interpolation names no complete literal path, so the pass
 * cannot say what it reads - and by the ruling on this row it refuses rather than skipping. That
 * would make five sites in the tree permanent failures, so each is declared here the way a finding
 * is excepted: by file and by the shape as it is written, with the reason a reviewer can argue
 * with. Keyed by the shape text rather than by line, because a line number moves under every edit
 * above it and the shape does not.
 *
 * Two directions, both failing the run: a shape that is not declared is a failure, and a declared
 * shape that no longer appears is a stale entry. The second is what stops this register from
 * becoming a list of shapes nobody looks at any more.
 */
const UNPARSEABLE = [
  {
    file: "tests/unit/manual-refund-arm.spec.ts",
    shape: "`../../packages/mail/templates/${t.name}.ejs`",
    why: "The template name is the case's own table entry; the file is packages/mail/templates/<name>.ejs and the five names are literals two functions above.",
  },
  {
    file: "tests/unit/refund-pending-copy.spec.ts",
    shape: "`../../packages/mail/templates/${name}.ejs`",
    why: "The same shape behind a helper that takes the name as a parameter; the callers pass literals, and this pass does not follow a parameter into its callers.",
  },
  {
    file: "tests/unit/ui-marker-and-header-images.spec.ts",
    shape: "`apps/${app}/next.config.js`",
    why: "The app is the loop's own literal list of app names; the path is apps/<app>/next.config.js and the list is the table.",
  },
  {
    file: "tests/unit/ui-marker-and-header-images.spec.ts",
    shape: "`apps/${app}/src`",
    why: "The same loop, and a directory rather than a file - the walk under it is what the case reads.",
  },
  {
    file: "tests/unit/unsubscribe-link-url.spec.ts",
    shape: "`../../apps/${app}/src/main.ts`",
    why: "The app is the literal array the case iterates over, two lines above the read.",
  },
];
const declaredShape = (file, line) => UNPARSEABLE.some((entry) => entry.file === file && line.includes(entry.shape));

/**
 * The run, as a function so a case can drive the parser without the walk and without the exit.
 * The module is required by `tests/unit/test-repo-paths.spec.ts`; the CLI path below is the only
 * thing that exits the process, which is what keeps a spec from ending the suite it runs in.
 */
const main = () => {
  const exceptions = new Set(EXCEPTIONS.map((entry) => `${entry.file}\u0000${entry.path}`));
  const findings = [];
  const covered = new Map();
  const unread = [];
  const declared = new Set();
  // Declared before the walk because a line the pass cannot parse pushes here while it runs.
  const unreadable = [];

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
      if (!line.includes("existsSync")) {
        for (const repoPath of literalClaims(line, file, [...helpers], lists)) {
          named += 1;
          const at = `${relative}:${index + 1}`;
          if (!covered.has(repoPath)) covered.set(repoPath, []);
          covered.get(repoPath).push(at);
          if (exceptions.has(`${relative}\u0000${repoPath}`)) continue;
          if (!fs.existsSync(path.join(ROOT, repoPath))) findings.push({ at, repoPath });
        }
      }

      if (line.includes("existsSync")) return;
      const verdict = classifyLine(line);
      // A shape this pass cannot parse fails the run instead of being skipped: a pass that reads a
      // prefix of a path and reports clean over the rest is the defect this whole row is about.
      if (verdict.unreadable) {
        if (declaredShape(relative, line)) {
          declared.add(`${relative}\u0000${UNPARSEABLE.find((entry) => entry.file === relative && line.includes(entry.shape)).shape}`);
          return;
        }
        unreadable.push(`${relative}:${index + 1} - ${verdict.unreadable}`);
        return;
      }
      for (const repoPath of verdict.claims) {
        named += 1;
        const at = `${relative}:${index + 1}`;
        if (!covered.has(repoPath)) covered.set(repoPath, []);
        covered.get(repoPath).push(at);
        if (exceptions.has(`${relative}\u0000${repoPath}`)) continue;
        if (!fs.existsSync(path.join(ROOT, repoPath))) findings.push({ at, repoPath, from: "the literals joined on this line, not a path the case named" });
      }
    });

    if (named === 0 && /readFileSync\s*\(/.test(text)) unread.push(relative);
  }

  const distinct = [...covered.keys()].sort();
  const sites = [...covered.values()].reduce((total, list) => total + list.length, 0);
  const scanned = walk(TEST_ROOT).length;

  for (const entry of UNPARSEABLE) {
    if (!declared.has(`${entry.file}\u0000${entry.shape}`)) {
      unreadable.push(`the declared shape \`${entry.shape}\` in ${entry.file} no longer appears - remove the entry`);
    }
  }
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
    return 2;
  }

  if (findings.length) {
    console.error(`test repo paths: ${findings.length} literal path(s) name a file that is not there\n`);
    for (const finding of findings) console.error(`  ${finding.at} names ${finding.repoPath}`);
    console.error("\nA renamed or deleted file leaves a spec pointing at it. Update the spec, or the read, in this cut.");
  }

  console.log(
    `test repo paths: ${distinct.length} distinct path(s) named by ${sites} claim(s) in tests/, ${findings.length === 0 ? "all present" : `${findings.length} missing`}`,
  );
  console.log(`declared exceptions: ${EXCEPTIONS.length}`);
  console.log(
    `not covered: ${unread.length} file(s) mention readFileSync and name no literal path this check can resolve - a directory walk, or a list built in another module.`,
  );

  return findings.length ? 1 : 0;
};

if (require.main === module) process.exit(main());

module.exports = { classifyLine, segmentClaims, joinArguments, literalClaims, main, UNPARSEABLE };
