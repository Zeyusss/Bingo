#!/usr/bin/env node
// Every money-screen refusal is written through the copy module, or it is a declared exception.
//
// The module (`packages/utils/money-refusal-copy.ts`), its edge twin
// (`apps/api-gateway/src/utils/edge-refusal-copy.ts`) and the operator cancel's copy
// (`packages/utils/operator-cancel-copy.ts`) hold the sentences a person reads when we refuse their
// money. The first two are imported by a server only; the third is the one an admin screen can
// reach, which is why it is a package rather than a service file. Nothing enforced that a new one is written there: the module said so in its
// own header, and a sentence added tomorrow in a handler nobody told about it would keep every
// case green.
//
// This freezes today's surface rather than claiming it is clean. Three shapes are findings:
//
//   phrase   the module's own third part, "nothing was changed", written by hand outside it - the
//            signature of a refusal that was composed instead of sent from the module;
//   forbidden  "Forbidden" as a whole sentence;
//   shop     "Shop not found".
//
// Every finding must match an allowlist entry keyed by file and enclosing function, and each
// entry declares how many findings it covers, so an exception cannot grow, shrink or drift onto
// another sentence without a decision. Reasons that say "deferred to cut B" mean the site is known
// and unswept; reasons that say "admin" mean the reader is an operator who does see these objects.
//
// What this cannot see, and it is written here rather than left to be discovered: the phrase arm is
// a proxy for the surface, not the surface. A refusal that says none of these words - "This account
// has no shop to withdraw from." was one - is invisible to it. Widening the arm is a decision, not
// a tidy.
//
// What it pins is the phrase and the count, not the words: an allowlisted function can have its
// sentence replaced with a different one that carries the same phrase and the count does not move.
// A reader should not take the allowlist for a pin on the sentence itself.
//
//   node scripts/check-money-refusal-surface.js [--write] [--root DIR] [--allowlist FILE]
//
// Exit 0 clean, 1 on any undeclared finding or a declared count that no longer matches, 2 when the
// walk finds no files or no findings at all (a scan that read nothing is not a pass).
const fs = require("fs");
const path = require("path");

const ROOT = process.cwd();
const MODULES = [
  "packages/utils/money-refusal-copy.ts",
  "apps/api-gateway/src/utils/edge-refusal-copy.ts",
  "packages/utils/operator-cancel-copy.ts",
];
const PATTERNS = [
  { kind: "phrase", source: "nothing was changed" },
  { kind: "forbidden", source: '"Forbidden"' },
  { kind: "shop", source: '"Shop not found"' },
];

const argOf = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const write = process.argv.includes("--write");
const root = path.resolve(argOf("root", ROOT));
const allowlistPath = path.resolve(argOf("allowlist", path.join(root, "scripts/money-refusal-surface-allowlist.json")));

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
 * Only declarations count. A first version also matched a bare `name(...) {`, which made `if` and
 * object-literal keys into function names - a key that changes when someone adds a branch above the
 * sentence, which is the drift the key exists to catch.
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

const files = [];
// apps/ and packages/: the shared packages hold refusal sentences too (packages/error-handler
// has one with its own row), and a scan whose purpose is the money-screen surface cannot skip a
// directory where we already know sentences live. .tsx is read for the same reason: a screen can
// carry a refusal of its own.
for (const top of ["apps", "packages"]) {
  const dir = path.join(root, top);
  if (fs.existsSync(dir)) files.push(...walk(dir));
}
if (files.length === 0) {
  console.error("money-refusal surface: read no files, which is a failure rather than a pass");
  process.exit(2);
}

const findings = [];
for (const file of files) {
  const rel = path.relative(root, file).split(path.sep).join("/");
  if (MODULES.includes(rel)) continue;
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, at) => {
    for (const { kind, source } of PATTERNS) {
      // Counted per occurrence rather than per line: two sentences on one line are two findings,
      // and a count that can only see the first is a count an exception can hide behind.
      const hits = line.match(new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")) || [];
      for (let i = 0; i < hits.length; i += 1) {
        findings.push({ file: rel, function: enclosing(lines, at), kind, line: at + 1 });
      }
    }
  });
}
if (findings.length === 0) {
  console.error("money-refusal surface: found no sentences at all, which is a failure rather than a pass");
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
  console.log(`money-refusal surface: wrote ${Object.keys(entries).length} entr(ies) covering ${findings.length} finding(s)`);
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
  console.error(`money-refusal surface: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`money-refusal surface: ${findings.length} finding(s) across ${Object.keys(allowlist).length} declared entr(ies), none undeclared`);
