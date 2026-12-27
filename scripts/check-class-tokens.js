#!/usr/bin/env node
// A class string in this tree may contain a bracket-arbitrary value - `z-[60]`, `w-[500px]`,
// `max-h-[90vh]` - and a token whose bracket does not close is not a class at all. Tailwind emits
// nothing for it, the browser ignores it, and the element silently loses whatever the token was
// meant to do.
//
// This exists because a migration script in this tree stripped `z-[100]` with a regex that took the
// closing bracket with it, leaving `fixed inset-0]`. That is an invalid class: the surface it was
// on stopped covering the viewport, and nothing went red. The ladder's own guard could not see it,
// because it reads a line for `fixed inset-0` and that substring survives the damage. A guard whose
// subject is the ladder should not grow an arm about class syntax, so the arm is here instead, and
// its name says what it reads.
//
// What it reads, and nothing else: under apps/ and packages/, on lines that are not comments,
//   - `className="..."`, `className='...'`, `className={`...`}`, `className={'...'}`, `className={"..."}`,
//     `class="..."` and `class='...'`: the whole string, token by token. The single-quoted attribute is
//     not an edge case - 242 lines across 27 files carry it, six of them a `fixed top-0 left-0` surface;
//   - `className={cn(...)}` and `className={clsx(...)}`: the string literals in the call's arguments,
//     read with balanced parentheses over the whole file, so a call prettier-formatted across fifteen
//     lines is read as one call and a nested call inside it does not end the arguments early.
// A token with a `]` and no `[`, or a `[` with no `]`, is a finding. A class list in a `className={...}`
// that is a ternary, a helper call or a variable - 47 sites - is NOT read, and neither is one passed
// through a prop or built by concatenation: see `doesNotCover` in scripts/guard-manifest.json.
//
//     node scripts/check-class-tokens.js [--json]
//
// Exit: 1 on any finding, 0 when every bracket closes.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".git"]);
const EXT = new Set([".tsx", ".ts", ".jsx", ".js"]);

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

// The positions a class list is written at in this tree.
const CLASS_SITES = [
  /className="([^"]*)"/g,
  /className='([^']*)'/g,
  /className={`([^`]*)`}/g,
  /className={'([^']*)'}/g,
  /className={"([^"]*)"}/g,
  /\bclass="([^"]*)"/g,
  /\bclass='([^']*)'/g,
  // A class list held in an object rather than on an element: `toastOptions: { className: "" }`,
  // and the admin withdrawals queue's status map, whose whole value is class strings. 22 sites at
  // the tree this was written against, and a malformed token in one of them was invisible until the
  // object-key position was read.
  /className:\s*"([^"]*)"/g,
  /className:\s*'([^']*)'/g,
];

// A class list is also written as `className={cn(...)}` or `className={clsx(...)}`, and a nested call
// inside it - `cn(base, other(1), "fixed inset-0")` - is why the arguments are read with balanced
// parentheses rather than up to the first `)`: an unbalanced read would stop at `other(1` and never
// see the class after it, which is the shape a reader assumes works.
const CALL_SITES = [/className={(?:cn|clsx)\(/g];

// A paren inside a string is not a paren: `cn("w-[calc(100%-1rem)]", "x")` and a class carrying a
// lone `(` both stay inside the argument list instead of ending the walk at the wrong place. The walk
// is over the whole file text, so a call formatted across lines and a call nested inside it are both
// read to the closing paren that actually matches.
const balancedArgs = (text, openIndex) => {
  let depth = 0;
  let quote = null;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, index);
    }
  }
  return null;
};

const LITERALS = /"([^"]*)"|'([^']*)'|`([^`]*)`/g;

const isComment = (line) => {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
};

// A bracket-arbitrary value may contain spaces - `font-[Work Sans]` is one class, and the two
// halves are not two tokens. So the balanced groups come out first, spaces and all, and what is
// left is a bracket that does not belong to one: a `]` whose `[` was eaten, or the reverse.
// Brackets nest: `[&:has([role=checkbox])]:pr-0` is one class with two pairs, and a regex that
// stopped at the first `]` would leave `)]:pr-0` behind and call it damage. So the groups come out
// with a stack, a matched pair collapses to one placeholder so the token stays one token, and an
// unmatched `[` is put back so the bracket check sees it.
const OPEN = "\u0000";
const balancedGroups = (body) => {
  let out = "";
  let depth = 0;
  for (const char of body) {
    if (char === "[") {
      depth += 1;
      if (depth === 1) out += OPEN;
      continue;
    }
    if (char === "]") {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      out += char;
      continue;
    }
    if (depth === 0) out += char;
  }
  if (depth > 0) out += "[".repeat(depth);
  return out.split(OPEN).join("");
};
const strayBracket = (token) => /[[\]]/.test(token);

const lineIndex = (text) => {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) if (text[index] === "\n") starts.push(index + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
};

const scan = () => {
  const files = [];
  for (const root of ROOTS) walk(path.join(ROOT, root), files);
  const findings = [];
  let tokens = 0;
  const report = (rel, line, body) => {
    for (const token of balancedGroups(body).split(/\s+/).filter(Boolean)) {
      tokens += 1;
      if (strayBracket(token)) findings.push({ file: rel, line, token });
    }
  };
  for (const file of files.sort()) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    const lineOf = lineIndex(text);
    const lines = text.split("\n");
    // The attribute forms are single-line by nature.
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (isComment(line)) continue;
      for (const pattern of CLASS_SITES) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(line)) !== null) report(rel, index + 1, match[1]);
      }
    }
    // A call may span lines: `className={cn(` with the arguments prettier-formatted over several lines
    // is 15 sites in this tree, so the balanced walk runs over the whole file text and each literal is
    // reported on the line it actually sits on.
    for (const callPattern of CALL_SITES) {
      callPattern.lastIndex = 0;
      let call;
      while ((call = callPattern.exec(text)) !== null) {
        const openIndex = call.index + call[0].length - 1;
        if (isComment(lines[lineOf(call.index) - 1] ?? "")) continue;
        const args = balancedArgs(text, openIndex);
        if (args === null) continue;
        LITERALS.lastIndex = 0;
        let literal;
        while ((literal = LITERALS.exec(args)) !== null) {
          const offset = openIndex + 1 + literal.index;
          report(rel, lineOf(offset), literal[1] ?? literal[2] ?? literal[3]);
        }
      }
    }
  }
  return { findings, tokens };
};

const main = () => {
  const json = process.argv.includes("--json");
  const { findings, tokens } = scan();
  if (json) {
    process.stdout.write(`${JSON.stringify({ tokens, findings }, null, 2)}\n`);
    return findings.length ? 1 : 0;
  }
  if (findings.length) {
    console.error("check-class-tokens: a class token has a bracket that does not close.");
    for (const finding of findings) {
      console.error(`  ${finding.file}:${finding.line}  ${finding.token}`);
    }
    console.error(
      `check-class-tokens: ${findings.length} finding(s) across ${tokens} class token(s). ` +
        `Tailwind emits nothing for such a token and the browser ignores it, so the element loses ` +
        `whatever the token was meant to do - silently.`,
    );
    return 1;
  }
  console.log(`check-class-tokens: ${tokens} class token(s), every bracket closed.`);
  return 0;
};

process.exit(main());
