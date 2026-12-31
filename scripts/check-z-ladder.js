#!/usr/bin/env node
// Every overlay reads a rung of the ladder, and a new hardcoded number inside one is a finding.
//
// The ladder in packages/utils/layers.ts is worth nothing if the next overlay is written with
// `z-50` in its class string: the surface stacks by a number somebody typed, and two surfaces that
// must be ordered against each other are ordered by whichever number was typed later. The migration
// that put eleven of them on rungs was done by hand, and this is the half that stops it un-finishing.
//
// What counts as an overlay: a full-viewport surface, in either of the two spellings this tree
// writes one - `fixed inset-0`, and `fixed top-0 left-0 w-full h-full`, which is the same surface as
// four utilities instead of one. The second is the spelling this check missed until #2879: seven
// surfaces carried it, six of them tying their own app's sidebar and winning by DOM order and the
// seventh painting under the sidebar with no z at all, and the guard reported a tree with none of
// them in it. Inside a surface, a numeric z or no rung at all is a finding. Outside one it is not
// this check's business: a badge, a dropdown, a decorative wash and a hover tooltip all live inside
// their own stacking context, and the row that asked for this check put them out of scope by name.
//
// The surface is the element's opening tag, not the line its class string sits on. A `zIndex:` is
// written on the line after the className as often as beside it - the migration that put this tree
// on rungs added `style={{ zIndex: LAYER.x }}` lines of their own - and a guard that reads one line
// counts those surfaces and never looks at their z. So the unit is the tag: from the line carrying
// the surface class to the line that closes the tag, which is where this element's own props are and
// where a text read can honestly claim to see. It stops at the first line that ends with `>` (an
// arrow function's `=>` does not close it), because past that is a child or a sibling rather than
// this surface, and it gives up after TAG_WINDOW lines: a tag longer than that is not read, and the
// surface is reported as unread rather than counted as clean.
//
// The ancestor rule is a window over text, not a JSX parse: a surface with no rung is excused by a
// rung-carrying surface up to twelve lines above it, and only if that one is indented less than it,
// so a sibling no longer excuses it. What that leaves is in scripts/guard-manifest.json, which names
// a third spelling, a surface nested deeper than the window, and a deeper-indented non-ancestor.
//
// Comments are skipped. layers.ts's own header quotes the numbers it replaced, and a scan that reds
// on its own documentation is a scan someone disables.
//
// The second half is the number itself, anywhere. An overlay that reads a rung is only half the
// ladder: a badge, a bar or a decorative wash written with `z-[20]` still orders itself by a number
// somebody typed, and the next surface to open near it inherits that ordering. So every numeric z
// literal in the tree is a finding unless scripts/z-literal-allow-list.json names it with a reason -
// the nine sites that predate the ladder and that mapping would be a per-surface judgement rather
// than a rename. A site that disappears without its entry going with it is a finding too, so the list
// cannot rot into a licence for numbers nobody has looked at.
//
//     node scripts/check-z-ladder.js [--json]
//
// Exit: 1 on any finding, 0 when every overlay reads a rung and every numeric z is a named exception.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".git"]);
const LADDER = "packages/utils/layers.ts";
const ALLOW_FILE = "scripts/z-literal-allow-list.json";
const ALLOW = require("./z-literal-allow-list.json");
const EXT = new Set([".tsx", ".ts", ".jsx", ".js"]);

// Two spellings of a full-viewport surface in this tree. `fixed inset-0` is the common one; the
// product and delete modals were written `fixed top-0 left-0 w-full h-full`, which is the same
// surface with four utilities instead of one, and a guard that knows only the first shape reports a
// tree with none of them in it.
const OVERLAY_SHAPES = [/fixed\s+inset-0\b/, /fixed\s+top-0\s+left-0\s+w-full\s+h-full/];
const overlayShape = (line) => OVERLAY_SHAPES.map((shape) => line.match(shape)).find(Boolean);
const isOverlay = (line) => Boolean(overlayShape(line));
const NUMERIC_CLASS = /\bz-\[?-?\d+\]?\b/;
const NUMERIC_STYLE = /\bzIndex:\s*-?\d+/;
// The literal half reads the arbitrary-value form (`z-[5]`) and a numeric `zIndex:`, not Tailwind's
// own scale. `z-10`, `z-20`, `z-50` are the tree's ordinary utility steps and there are fifty-odd of
// them; the row that asked for this check named the arbitrary form and the inline number, and a rule
// that swallowed the scale would be an allow-list of fifty entries nobody would read.
const NUMERIC_ARBITRARY = /\bz-\[-?\d+\]/;
// Every match on a line, not the first: the collector below used `line.match(...)`, which records one
// literal per line, so a second `z-[90]` written beside an allowed one on the same line was invisible
// and the check printed clean. The boolean test it replaced read the whole line, so the collector has
// to be at least as strong as what it replaced.
const NUMERIC_ARBITRARY_ALL = /\bz-\[-?\d+\]/g;
const NUMERIC_STYLE_ALL = /\bzIndex:\s*-?\d+/g;
// A rung written as a style prop, on this line or in the tag that follows it.
const RUNG = /zIndex:\s*(?:\{\s*)?LAYER\./;
// How far back to look for an enclosing overlay that carries a rung. An inner scrim inside a modal
// is the case: admin-ui's shared/components/ui/modal.tsx has the rung on its parent at :19 and none
// on the scrim at :20, deliberately, because the parent is the surface. A window rather than a
// parse: this reads a text file, not JSX, and the register entry says so.
const ANCESTOR_WINDOW = 12;
// How far a surface's own opening tag may run before this pass says it could not read it. Ten is the
// window the rung test already used for the same reason - a surface's props are written within a
// screenful of its className - and the point of naming it here is that a tag past it is reported as
// unread, not treated as a tag with no z in it.
const TAG_WINDOW = 10;
// Where this line closes the element's opening tag, as a column, or -1 when it does not close one.
//
// A `>` is the tag's own close unless it sits inside a quoted string or inside a `{...}` expression.
// Those two are the ways a text read mistakes a prop's punctuation for the tag's: an arrow-function
// prop's `=>` and a comparison (`items.length > 0`) both put their `>` inside braces, and a `>` in a
// title attribute is inside quotes. A `=` test was written here as well and is not in the code: with
// the brace count in place nothing can reach it, and a mutation that deleted it alone left every case
// green - an unpinned half, which is the shape this row exists to remove rather than add.
// The line does not have to END at that `>`. It used to: the rule was "a line ending in `>` and not in
// `=>`", and a tag that closes mid-line - `<div className="fixed inset-0">{children}` - therefore
// never closed on its own line, so the span walked into the children and a child's `zIndex` was read
// as the parent's rung. Measured on a fixture before this changed: base reported `no-rung` on the
// parent, the line-ending rule reported nothing at all, and the control with the parent's own rung
// was clean on both - a red turned green, which is the direction nobody looks at again.
const closeColumn = (line) => {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch !== ">" || depth > 0) continue;
    return i;
  }
  return -1;
};

const walk = (dir, out) => {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (EXT.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
};

const isComment = (line) => {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
};

const scan = ({ root = ROOT } = {}) => {
  const files = [];
  for (const dir of ROOTS) walk(path.join(root, dir), files);
  const findings = [];
  let overlays = 0;
  let read = 0;
  for (const file of files.sort()) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    if (rel === LADDER) continue;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    // The element's opening tag: from the surface's own line to the line that closes it. `closed` is
    // the difference between "this surface carries no z" and "this pass could not see the end of it".
    // The element's opening tag, as text: from the line that opens it to the character that closes it.
    // The surface's class can sit below the tag's own `<` - 15 of the 46 surfaces at this head carry
    // text above the className line, three of them real attributes - and a pass that started at the
    // className line read a rung written above it as no rung at all.
    const tagStart = (index) => {
      if (/^\s*</.test(lines[index])) return index;
      for (let at = index - 1; at >= Math.max(0, index - TAG_WINDOW); at -= 1) {
        if (closeColumn(lines[at]) !== -1) return index;
        if (/^\s*</.test(lines[at])) return at;
      }
      return index;
    };
    const tagSpan = (index) => {
      const from = tagStart(index);
      const last = Math.min(lines.length - 1, from + TAG_WINDOW);
      for (let at = from; at <= last; at += 1) {
        const column = closeColumn(lines[at]);
        if (column !== -1) return { from, to: at, closed: true, cut: column };
      }
      return { from, to: last, closed: false, cut: -1 };
    };
    // One line of the span. The closing line stops at the `>` that closed it, because what follows on
    // that line is a child or a sibling: `<div className="fixed inset-0">{...}` is one line, and a
    // child's `zIndex` written after the parent's `>` is not the parent's.
    const spanLine = (span, at) =>
      at === span.to && span.cut >= 0 ? lines[at].slice(0, span.cut + 1) : lines[at];
    const inSpan = (span, pattern) => {
      for (let at = span.from; at <= span.to; at += 1) {
        if (pattern.test(spanLine(span, at))) return at;
      }
      return -1;
    };
    const tagHasRung = (index) => inSpan(tagSpan(index), RUNG) !== -1;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (isComment(line) || !isOverlay(line)) continue;
      overlays += 1;
      const span = tagSpan(index);
      // A tag this pass could not read to its end is not a surface with no z in it. It is counted, and
      // it is reported as unread, because "every one on a rung" about a surface nobody looked at is
      // the sentence this row exists to stop.
      if (!span.closed) {
        findings.push({ file: rel, line: index + 1, text: line.trim(), kind: "unread", shape: overlayShape(line)[0] });
        continue;
      }
      read += 1;
      const numericAt = Math.max(inSpan(span, NUMERIC_CLASS), inSpan(span, NUMERIC_STYLE));
      if (numericAt !== -1) {
        findings.push({
          file: rel,
          line: numericAt + 1,
          text: spanLine(span, numericAt).trim(),
          kind: "numeric",
          shape: overlayShape(line)[0],
          surfaceLine: index + 1,
        });
        continue;
      }
      // A surface with no rung at all is the other half: it stacks by DOM order and by whatever
      // ancestor it happens to sit in, which is how delete.discount-codes.tsx went unnoticed while
      // every other surface in the tree was being counted.
      if (tagHasRung(index)) continue;
      // An enclosing surface, not merely an earlier one: the candidate has to be indented less than
      // the surface it is supposed to contain, which is what separates a scrim inside a modal from a
      // sibling modal that happens to sit a few lines above it in the file. Indentation is the only
      // nesting signal a text read has, so this is a heuristic and the register says so - but a
      // sibling at the same depth no longer excuses a surface with no rung of its own.
      const depth = lines[index].length - lines[index].trimStart().length;
      let enclosed = false;
      for (let back = index - 1; back >= Math.max(0, index - ANCESTOR_WINDOW); back -= 1) {
        if (!isOverlay(lines[back]) || !tagHasRung(back)) continue;
        const outer = lines[back].length - lines[back].trimStart().length;
        if (outer < depth) {
          enclosed = true;
          break;
        }
      }
      if (!enclosed) {
        findings.push({ file: rel, line: index + 1, text: line.trim(), kind: "no-rung", shape: overlayShape(line)[0] });
      }
    }
  }
  return { findings, overlays, read, unread: overlays - read, files: files.length };
};

// Every numeric z in the tree, not only the ones on a full-viewport surface. Keyed by file and by
// the literal as written, so the allow-list can say "this one, once, and here is why" rather than
// "this file may carry numbers".
const collectLiterals = (sources) => {
  const found = new Map();
  for (const { rel, text } of sources) {
    if (rel === LADDER) continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (isComment(line)) continue;
      const literals = [
        ...[...line.matchAll(NUMERIC_ARBITRARY_ALL)].map((match) => match[0]),
        ...[...line.matchAll(NUMERIC_STYLE_ALL)].map((match) => match[0]),
      ];
      for (const written of literals) {
        const key = `${rel}|${written.replace(/\s+/g, " ")}`;
        const entry = found.get(key) ?? { file: rel, literal: written.replace(/\s+/g, " "), count: 0, lines: [] };
        entry.count += 1;
        entry.lines.push(index + 1);
        found.set(key, entry);
      }
    }
  }
  return found;
};

const compareAllow = (found, allow) => {
  const findings = [];
  const stale = [];
  for (const [key, entry] of found) {
    const allowed = allow[key];
    if (!allowed) {
      findings.push({ ...entry, kind: "literal", allowed: 0 });
      continue;
    }
    if (entry.count > allowed.count) findings.push({ ...entry, kind: "literal", allowed: allowed.count });
  }
  for (const key of Object.keys(allow)) {
    if (!found.has(key)) stale.push({ key, kind: "literal-stale", reason: allow[key].reason });
  }
  return { findings, stale };
};

const scanLiterals = ({ root = ROOT } = {}) => {
  const files = [];
  for (const dir of ROOTS) walk(path.join(root, dir), files);
  const sources = files
    .sort()
    .map((file) => ({ rel: path.relative(ROOT, file).split(path.sep).join("/"), text: fs.readFileSync(file, "utf8") }));
  const found = collectLiterals(sources);
  const { findings, stale } = compareAllow(found, ALLOW);
  return { findings, stale, literals: found.size };
};

const main = ({ root = ROOT, argv = process.argv } = {}) => {
  const json = argv.includes("--json");
  const { findings, overlays, read, unread, files } = scan({ root });
  const { findings: literalFindings, stale, literals } = scanLiterals({ root });
  // Fails closed. A tree this check cannot read is not a tree with no literals in it: if the roots moved,
  // the walk reads nothing and every rule below is satisfied by an empty population, so the step would go
  // green on every landing after the move and say nothing. Every guard in this folder that has been through
  // a review has this line, and this one did not.
  if (files === 0) {
    console.error(
      `check-z-ladder: no file was read under ${ROOTS.join(", ")} at ${root}. That is not a clean tree - ` +
        "it is a check that measured nothing, so it cannot report one.",
    );
    return 1;
  }
  const total = findings.length + literalFindings.length + stale.length;
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ overlays, read, unread, findings, literals, literalFindings, stale }, null, 2)}\n`,
    );
    return total ? 1 : 0;
  }
  if (literalFindings.length || stale.length) {
    console.error(`check-z-ladder: a numeric z outside the ladder, or an exception that is gone.`);
    for (const finding of literalFindings) {
      console.error(
        `  ${finding.file}:${finding.lines.join(",")}  [numeric z ${finding.literal}]  ` +
          `${finding.count} site(s), ${finding.allowed} allowed`,
      );
    }
    for (const gone of stale) {
      console.error(`  ${gone.key}  [stale exception]  no longer in the tree: ${gone.reason}`);
    }
    console.error(
      `check-z-ladder: exceptions live in ${ALLOW_FILE}, one line per site with the reason it is not on a rung. ` +
        `A new surface reads LAYER from ${LADDER} instead.`,
    );
  }
  if (findings.length) {
    console.error("check-z-ladder: an overlay stacks by a number rather than a rung.");
    for (const finding of findings) {
      const what = finding.kind === "no-rung" ? "no rung" : "numeric z";
      console.error(`  ${finding.file}:${finding.line}  [${what}]  (${finding.shape})  ${finding.text}`);
    }
    console.error(
      `check-z-ladder: ${findings.length} finding(s) across ${overlays} full-viewport surface(s), ` +
        `${read} of them read${unread ? ` and ${unread} unread` : ""}. ` +
        `A surface that stacks reads LAYER from ${LADDER}: style={{ zIndex: LAYER.modal }}. ` +
        `The shape named on each finding is the one that makes that line a full-viewport surface; ` +
        `a surface that is not an overlay should not carry either of them.`,
    );
    return 1;
  }
  if (total) return 1;
  console.log(
    `check-z-ladder: ${files} file(s) read under ${ROOTS.join(", ")}; ${overlays} full-viewport surface(s), ` +
      `${read} of them read, every one read on a rung; ${literals} numeric z site(s), every one a named exception.`,
  );
  return 0;
};

if (require.main === module) {
  process.exit(main());
}

module.exports = { scan, scanLiterals, collectLiterals, compareAllow, isComment, main };
