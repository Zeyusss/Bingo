#!/usr/bin/env node
// Two source scans, one harness. The harness's rule is the point of the file: a site the pass
// cannot read is a refusal with its file and line (exit 3), never a silent skip. A scan that
// quietly drops what it does not understand reports a smaller number and reads as coverage.
//
//   node scripts/check-claim-scans.js --pass raise
//   node scripts/check-claim-scans.js --pass citations [--json]
//
// PASS ONE (`raise`): the early returns of `raiseRefundedMinorToTotal`.
//
// Its subject is every return whose condition reads the column at the total - `differenceMinor ===
// 0`, or `recorded >= totalMinor`. On those the marker at the total must be in the same condition:
// the early return used to fire on the column alone, and that skipped the two facts that matter on
// the one shape it catches. A decision can reserve the whole order, raising the column to the total
// without money moving, and then a provider refund of the whole charge arrives: the column needs
// nothing, the marker needs everything, and the old return wrote neither.
//
// Named out of subject by their own conditions, so a later reader does not read their absence as an
// oversight - none of them reads a total at all:
//   wantedIds.some((id) => settledIds.includes(id))   -> already_settled
//   wantedIds.some((id) => failedIds.includes(id))    -> already_failed
//   claim.arm === "one"                               -> already_counted
//   written?.count === 0                              -> settled_elsewhere / conflict
//
// PASS TWO (`citations`): a `file:line` citation in a comment or a `"reason"` string.
//
// Subject: a citation naming a file that exists in the tree, with a line number. The checks are
// that the file resolves, the line is in range, and the line still carries an identifier the
// sentence names - a backticked token on the same line. What is out of subject is named in the
// header below: a guarantee, a call-site list, "only X reads this" and every other checkable claim
// that is not a citation. Those belong to the sweep, not to a gate.
//
// Recognised citation shapes, written down so the boundary is a rule rather than a parser accident:
//   <name>.<ext>:<digits>            where ext is ts, tsx, js, mjs, json or md
//   <path>/<name>.<ext>:<digits>     resolved from the repository root
//   either of the above, then `-<digits>`: a span. Both ends resolve, both are checked against the
//     file, and the identifier the sentence names is looked for across the span and the window
//     after it. A span whose second number is before its first names nothing, so it is refused: the
//     first grammar read such a citation as its first number alone and never looked at the rest.
// The measurement this cut ships rather than a gate is `scripts/claim-scan-baseline.json`: the first
// run's three counts and the full finding list, which is the next cut's scope.
//
// Anything with that shape that this pass cannot resolve - no such file, several files with that
// basename and no path to choose between them, a line past the end - is a refusal, not a skip.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
// `fixtures` is skipped because it holds the files this pass is tested against: a fixture that
// names a line that is not there would otherwise be a finding in every run over the real tree, and
// the tree's own measurement would carry the harness's furniture in it. The files live at
// `tests/claim-scans/fixtures`, deliberately not under `tests/fixtures`: another spec makes that
// directory and removes it with a non-recursive rmdir, so anything left there reds a spec it never
// touched.
const SKIP = new Set(["node_modules", ".git", ".next", "dist", "coverage", "fixtures"]);
const EXTS = [".ts", ".tsx", ".js", ".mjs", ".json", ".md"];
// A citation names a line, and often a span of them. The first grammar stopped at the first number,
// so the second was never part of the subject and the end of a range was never examined - five
// ranges reading backwards sat in a tree this pass reported clean over.
const CITATION = /([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|json|md)):(\d{1,6})(?:-(\d{1,6}))?/g;
const TOKEN = /`([A-Za-z_$][\w$]*)(?::[^`]*)?`/g;

const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (EXTS.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
};

// ---------------------------------------------------------------- pass one

const RAISE_FILE = "apps/order-service/src/utils/order-refund-record.ts";
const RAISE_NAME = "raiseRefundedMinorToTotal";
const COLUMN_AT_TOTAL = [/differenceMinor\s*===\s*0/, /\brecorded\s*>=\s*(?:input\.)?totalMinor/];
const MARKER_AT_TOTAL = /movedMinor\s*===\s*0/;

const functionBody = (lines, from) => {
  const end = lines.findIndex((line, i) => i > from && /^\};/.test(line));
  return end === -1 ? null : { start: from, end };
};

const scanRaise = (root) => {
  const file = path.join(root, RAISE_FILE);
  if (!fs.existsSync(file)) return { findings: [], refusals: [{ file: RAISE_FILE, line: 0, why: "the file under scan does not exist" }] };
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const at = lines.findIndex((line) => line.includes(`export const ${RAISE_NAME} =`));
  if (at === -1) return { findings: [], refusals: [{ file: RAISE_FILE, line: 0, why: `no declaration of ${RAISE_NAME}` }] };
  const body = functionBody(lines, at);
  if (!body) return { findings: [], refusals: [{ file: RAISE_FILE, line: at + 1, why: "the function's body could not be closed" }] };

  const findings = [];
  const refusals = [];
  const open = []; // { depth, condition, line }
  let depth = 0;
  let inSubject = 0;
  for (let i = body.start; i <= body.end; i += 1) {
    const raw = lines[i];
    const line = raw.replace(/\/\/.*$/, "");
    const ifMatch = /^\s*if\s*\((.*)\)\s*\{?\s*$/.exec(line) || /^\s*if\s*\((.*)\)\s*return\b/.exec(line);
    if (ifMatch) open.push({ depth: depth + (line.includes("{") ? 1 : 0), condition: ifMatch[1], line: i + 1 });
    const returnAt = /\breturn\b/.exec(line);
    if (returnAt && !/^\s*\/\//.test(raw)) {
      const inlineIf = /if\s*\((.*)\)\s*return\b/.exec(line);
      const condition = inlineIf ? inlineIf[1] : [...open].reverse().find((entry) => entry.depth <= depth)?.condition;
      if (condition === undefined) {
        // The function's own return, at its body's top level, is not an early return: the subject is
        // the returns a condition fires. A return with no condition that is NOT at that level is one
        // this pass could not place, and that is a refusal.
        if (depth > 1) refusals.push({ file: RAISE_FILE, line: i + 1, why: "a return whose condition this pass cannot place" });
      } else if (COLUMN_AT_TOTAL.some((shape) => shape.test(condition))) {
        inSubject += 1;
        if (!MARKER_AT_TOTAL.test(condition)) {
          findings.push({
            file: RAISE_FILE,
            line: i + 1,
            why: `this return reads the column at the total without requiring the marker at the total: if (${condition.trim()})`,
          });
        }
      }
    }
    for (const char of line) {
      if (char === "{") depth += 1;
      if (char === "}") {
        depth -= 1;
        while (open.length && open[open.length - 1].depth > depth) open.pop();
      }
    }
  }
  if (inSubject === 0) refusals.push({ file: RAISE_FILE, line: at + 1, why: `no early return in ${RAISE_NAME} reads the column at the total, so this pass measured nothing` });
  return { findings, refusals, measured: inSubject };
};

// ---------------------------------------------------------------- pass two

const isSubjectLine = (line) => {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || line.includes('"reason"');
};

const scanCitations = (window, root) => {
  const files = walk(root);
  const byName = new Map();
  for (const file of files) {
    const name = path.basename(file);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(file);
  }
  const findings = [];
  const refusals = [];
  const kinds = { "ambiguous-resolvable": 0, "ambiguous-no-token": 0, missing: 0, "out-of-range": 0 };
  const refuse = (where, kind, why) => {
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    refusals.push({ ...where, kind, why });
  };
  let clean = 0;
  let sites = 0;
  const linesOf = (file) => {
    if (!linesOf.cache.has(file)) linesOf.cache.set(file, fs.readFileSync(file, "utf8").split("\n"));
    return linesOf.cache.get(file);
  };
  linesOf.cache = new Map();
  const carriesToken = (file, number, tokens) => {
    const target = linesOf(file);
    const cited = target.slice(number - 1, number - 1 + window + 1).join("\n");
    return tokens.some((token) => cited.includes(token));
  };
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      if (!isSubjectLine(line)) return;
      for (const match of line.matchAll(CITATION)) {
        const [, named, digits, endDigits] = match;
        const number = Number(digits);
        const end = endDigits === undefined ? number : Number(endDigits);
        // The citation as the sentence wrote it, so a finding names the span it read rather than the
        // start of one. A finding about a two-line span used to print only that span's start line,
        // which reads as a claim about a single line in the one output whose subject is that the
        // second number was read.
        const citation = endDigits === undefined ? `${named}:${digits}` : `${named}:${digits}-${endDigits}`;
        sites += 1;
        const where = { file: rel(file), line: index + 1 };
        // A range the grammar could not finish is refused rather than read as the first two numbers
        // and dropped past the rest. Three shapes reach here: a third segment, a dash the grammar
        // does not read as the separator at all - the en dash and the em dash people type, and a
        // hyphen with spaces around it - and a hyphen with nothing after it. The digit-only test this
        // replaces caught only a third segment that carried digits (`:2-6-8`) and missed both `:2-`
        // and `:2-6-`. A citation that meant a span was then answered as whatever its start line
        // alone is: a finding where that line carries no token, a clean site where it does, and the
        // clean case is the silent degradation this pass exists to prevent.
        const afterCitation = line.slice(match.index + match[0].length);
        // The dash family rather than the ascii hyphen alone, and a space before it counts only when
        // a number follows, so a dash and then ordinary prose after a citation is left alone.
        if (/^(?:[-\u2013\u2014]|\s+[-\u2013\u2014]\s*(?=\d))/.test(afterCitation)) {
          refuse(where, "unparseable-range", `"${line.slice(match.index, match.index + match[0].length + 8).trim()}" carries a third range segment, a dash this grammar does not read as a separator, or a hyphen with nothing after it, so this pass cannot say which span is meant`);
          continue;
        }
        if (end < number) {
          refuse(where, "inverted-range", `"${named}:${digits}-${endDigits}" reads backwards - ${end} is before ${number}, so the span it names is empty`);
          continue;
        }
        const tokens = [...line.matchAll(TOKEN)].map((token) => token[1]).filter((token) => !named.includes(token));
        let target = null;
        if (named.includes("/")) {
          const candidate = path.join(root, named);
          if (fs.existsSync(candidate)) target = candidate;
        } else {
          const candidates = byName.get(named) ?? [];
          if (candidates.length === 1) target = candidates[0];
          else if (candidates.length > 1) {
            // A basename several files share is disambiguated by the identifier the sentence names -
            // the one thing a reader would use. It resolves only when exactly one candidate carries
            // that identifier on the cited line or the window after it; two or more is a refusal,
            // because picking one of them would be a guess dressed as a check.
            const matching = candidates.filter((candidate) => carriesToken(candidate, number, tokens));
            if (matching.length === 1) target = matching[0];
            else if (matching.length > 1) {
              refuse(where, "ambiguous-resolvable", `"${named}:${digits}" names ${candidates.length} files in the tree and ${matching.length} of them carry the named identifier, so this pass cannot say which line is meant`);
              continue;
            } else {
              refuse(where, "ambiguous-no-token", `"${named}:${digits}" names ${candidates.length} files in the tree and the sentence names no identifier that tells them apart`);
              continue;
            }
          }
        }
        if (!target) {
          refuse(where, "missing", `"${named}:${digits}" names a file that is not in the tree`);
          continue;
        }
        const targetLines = linesOf(target);
        if (number < 1 || number > targetLines.length) {
          refuse(where, "out-of-range", `"${named}:${digits}" is past the end of ${rel(target)}, which has ${targetLines.length} lines`);
          continue;
        }
        if (end > targetLines.length) {
          refuse(where, "out-of-range", `"${named}:${digits}-${endDigits}" ends past the end of ${rel(target)}, which has ${targetLines.length} lines`);
          continue;
        }
        // A citation names a site, and a site is often a declaration line followed by the few lines
        // that carry what the sentence is about, so the window is part of the recognised shape
        // rather than a tolerance tuned until the tree looked clean: the number is printed with the
        // result and is the same for every site.
        if (tokens.length === 0) {
          // Nothing is named to check the line against. The file and the range were checked, and that
          // is all this site can be measured on - it is counted as clean rather than as a skip,
          // because the citation resolved.
          clean += 1;
          continue;
        }
        // The span is the citation's own: a range is checked across the lines it names, with the
        // same window after the last one. The first grammar checked only the start plus the window,
        // so a sentence naming something in the middle of a long range read as a finding.
        const cited = targetLines.slice(number - 1, end - 1 + window + 1).join("\n");
        if (tokens.some((token) => cited.includes(token))) clean += 1;
        else findings.push({ ...where, why: `"${citation}" points at ${JSON.stringify(targetLines[number - 1].trim().slice(0, 120))}, which carries none of ${tokens.map((t) => `\`${t}\``).join(", ")}` });
      }
    });
  }
  return { findings, refusals, kinds, measured: sites, clean };
};

// ---------------------------------------------------------------- the harness

const argOf = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};

const main = () => {
  const pass = argOf("pass", "");
  if (pass !== "raise" && pass !== "citations") {
    process.stderr.write("--pass must be raise or citations\n");
    process.exit(2);
  }
  const window = Number(argOf("window", "2"));
  const root = path.resolve(argOf("root", ROOT));
  const result = pass === "raise" ? scanRaise(root) : scanCitations(Number.isFinite(window) ? window : 2, root);
  const json = process.argv.includes("--json");
  if (json) {
    process.stdout.write(`${JSON.stringify({ pass, ...result }, null, 2)}\n`);
  } else {
    for (const finding of result.findings) process.stdout.write(`FINDING ${finding.file}:${finding.line} - ${finding.why}\n`);
    for (const refusal of result.refusals) process.stdout.write(`REFUSED ${refusal.file}:${refusal.line} - ${refusal.why}\n`);
    process.stdout.write(
      `claim scans: pass ${pass}, ${result.measured ?? 0} site(s) in subject, ${result.findings.length} finding(s), ` +
        `${result.refusals.length} refused${result.clean === undefined ? "" : `, ${result.clean} clean`}` +
        `${result.kinds ? ` (${Object.entries(result.kinds).map(([kind, count]) => `${kind} ${count}`).join(", ")})` : ""}` +
        `${pass === "citations" ? `, window ${window}` : ""}\n`,
    );
  }
  if (result.refusals.length > 0) process.exit(3);
  if (result.findings.length > 0) process.exit(1);
  process.exit(0);
};

main();
