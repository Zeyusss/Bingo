#!/usr/bin/env node
// A currency is printed by the formatter that owns it, never spliced onto its output.
//
// `packages/utils/currency.ts` is the one place the currency is decided: `formatEgp` and
// `formatEgpCompact` end their string with `CURRENCY`, so a caller writes `formatEgp(total)` and
// gets "1,234.00 EGP". A caller that writes `` `${formatEgp(total)} EGP` `` gets "1,234.00 EGP EGP",
// and `formatEgp(total) + CURRENCY` gets the same. Neither throws, neither fails a case, and both are
// read by a buyer or a seller as the price of something.
//
// Nothing enforced this. The module's header says the currency lives there, which is a sentence
// rather than a gate, so this freezes today's surface instead of claiming it is clean. It is the
// same walk as scripts/check-money-refusal-surface.js - apps/ and packages/, allowlist keyed by
// file and enclosing function, an exact count per entry - with one shape:
//
//   splice   a line that calls one of the currency formatters and also carries the currency as a
//            literal (`"EGP"`, `'EGP'`, a template's EGP, or the `CURRENCY` constant).
//
// Every finding must match an allowlist entry, and each entry declares how many findings it covers,
// so an exception cannot grow, shrink or drift onto another line without a decision.
//
// What this cannot see, written here rather than left to be discovered (row 2683 is the warning:
// a literal-pattern guard measures only what it can still see):
//
//   - a splice assembled in two statements - `const money = formatEgp(total);` then
//     `const label = money + " EGP";` - because the finding is a line and the two halves are not on
//     one;
//   - a formatter that is not in FORMATTERS, or a currency that arrives as a variable rather than a
//     literal or `CURRENCY`;
//   - a currency that is not EGP at all: the arm matches `EGP` and `CURRENCY`, so `formatEgp(total)
//     + " LE"` - two currencies on one amount, which is a real shape on this platform - is invisible
//     to it. Widening the arm to a list of currency words is a decision, not a tidy;
//   - text assembled at runtime from fragments, and anything a template builds across lines;
//   - a trailing comment on a code line is read as code, while a whole-line comment is skipped. The
//     comment that explains why a splice was removed is the case this matters for.
//
// It also does not decide whether a declared splice is good copy, only that someone declared it.
//
//   node scripts/check-currency-splice.js [--write] [--root DIR] [--allowlist FILE]
//
// Exit 0 clean, 1 on any undeclared finding or a declared count that no longer matches, 2 when the
// walk reads no files or sees no currency formatter at all (a scan that read nothing is not a pass).
const fs = require("fs");
const path = require("path");

const ROOT = process.cwd();
// The module that decides the currency builds the string on purpose, so it is the one file the
// shape is correct in.
const MODULES = ["packages/utils/currency.ts"];
const FORMATTERS = ["formatEgp", "formatEgpCompact"];
const KIND = "splice";

const argOf = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const write = process.argv.includes("--write");
const root = path.resolve(argOf("root", ROOT));
const allowlistPath = path.resolve(argOf("allowlist", path.join(root, "scripts/currency-splice-allowlist.json")));

const walk = (dir) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      out.push(...walk(full));
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.endsWith(".spec.ts") &&
      !entry.name.endsWith(".spec.tsx")
    ) {
      out.push(full);
    }
  }
  return out;
};

/**
 * The nearest function declaration above a line: the function a finding sits in.
 *
 * Only declarations count. A bare `name(...) {` also matches `if` and object-literal keys, and a key
 * that changes when someone adds a branch above the line is the drift the key exists to catch.
 */
const DECLARATIONS = [
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/,
  /^\s*(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=\s*(?:async\s*)?(?:function|\(|<)/,
];
const enclosing = (lines, at) => {
  for (let i = at; i >= 0; i -= 1) {
    for (const pattern of DECLARATIONS) {
      const m = lines[i].match(pattern);
      if (m) return m[1];
    }
  }
  return "(top level)";
};

const FORMATTER_CALL = new RegExp(`\\b(?:${FORMATTERS.join("|")})\\s*\\(`);
// The currency as a word, or the constant that holds it. `EGP` is matched with word boundaries and
// case-sensitively, so the formatter's own name (`formatEgp`) is not the currency and
// `FREE_SHIPPING_THRESHOLD_EGP` - an `_` is a word character - is not either, while a template's
// bare ` EGP ` is, which is the splice this exists for.
const CURRENCY_LITERAL = /\bEGP\b|\bCURRENCY\b/;
const isComment = (line) => {
  const trimmed = line.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
};

const files = [];
// apps/ and packages/ both: a screen in admin-ui splices as readily as a service, and the shared
// packages hold the builders a service composes its sentences from.
for (const top of ["apps", "packages"]) {
  const dir = path.join(root, top);
  if (fs.existsSync(dir)) files.push(...walk(dir));
}
if (files.length === 0) {
  console.error("currency splice: read no files, which is a failure rather than a pass");
  process.exit(2);
}

const findings = [];
let formatterCalls = 0;
for (const file of files) {
  const rel = path.relative(root, file).split(path.sep).join("/");
  if (MODULES.includes(rel)) continue;
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, at) => {
    if (isComment(line)) return;
    if (FORMATTER_CALL.test(line)) formatterCalls += 1;
    if (FORMATTER_CALL.test(line) && CURRENCY_LITERAL.test(line)) {
      findings.push({ file: rel, function: enclosing(lines, at), kind: KIND, line: at + 1 });
    }
  });
}
if (formatterCalls === 0) {
  console.error("currency splice: found no currency formatter call at all, which is a failure rather than a pass");
  process.exit(2);
}

const counts = new Map();
for (const f of findings) {
  const key = `${f.file}::${f.function}::${f.kind}`;
  counts.set(key, (counts.get(key) || 0) + 1);
}

if (write) {
  const existing = fs.existsSync(allowlistPath) ? JSON.parse(fs.readFileSync(allowlistPath, "utf8")) : { entries: {} };
  const entries = {};
  for (const [key, count] of [...counts.entries()].sort()) {
    entries[key] = { count, reason: (existing.entries[key] || {}).reason || "TODO" };
  }
  fs.writeFileSync(allowlistPath, `${JSON.stringify({ entries }, null, 2)}\n`);
  console.log(`currency splice: wrote ${Object.keys(entries).length} entr(ies) covering ${findings.length} finding(s)`);
  process.exit(0);
}

const allowlist = fs.existsSync(allowlistPath)
  ? JSON.parse(fs.readFileSync(allowlistPath, "utf8")).entries
  : {};

const problems = [];
for (const [key, count] of [...counts.entries()].sort()) {
  const entry = allowlist[key];
  if (!entry) {
    problems.push(`undeclared: ${key} (${count} finding(s))`);
  } else if (entry.count !== count) {
    problems.push(`count moved: ${key} declared ${entry.count}, found ${count}`);
  } else if (!entry.reason || entry.reason === "TODO") {
    problems.push(`no reason: ${key}`);
  }
}
for (const key of Object.keys(allowlist)) {
  if (!counts.has(key)) problems.push(`stale entry: ${key} matches nothing now`);
}

if (problems.length > 0) {
  console.error(`currency splice: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(
  `currency splice: ${findings.length} finding(s) across ${Object.keys(allowlist).length} declared entr(ies), none undeclared, over ${formatterCalls} formatter call(s)`,
);
