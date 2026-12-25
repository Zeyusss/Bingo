#!/usr/bin/env node
// A `'use client'` / `'use server'` directive is a directive only while it is the module's first
// statement. Above an import it is a string expression React never reads: the module quietly
// becomes a server module (or a client one), and nothing goes red - the file compiles, the suite
// passes, and the only symptom is behaviour that disagrees with the sentence at the top of the file.
//
// The evidence is one patch, one hand, three files: two put the directive first, the third put a new
// import above it, and the reviewer refused the cut on that line alone. That is what a rule with no
// check looks like in practice - known, written down in review, enforced by nothing.
//
// The rule, D1: in every module under apps/ and packages/ whose top level carries a module
// directive, that directive is the first statement. Comments and blank lines are not statements, so
// a licence header or a doc comment above it is fine - that shape is all over this tree and is not
// the defect. What may not sit above it is anything else: an import, a const, a type alias, an
// export, a call.
//
// What it does not cover, said here rather than left implied:
//  - a directive inside a function body. `'use server'` at the top of an action marks that action,
//    not the module, and it is legal below imports; this reads module statements only, so those are
//    out of scope rather than quietly passed.
//  - a directive whose text is not a plain string literal - a template literal, a concatenation, an
//    escape. No site writes one, and no reader could grep for it either.
//  - files outside apps/ and packages/. A directive in a spec, a script or a config file does
//    nothing, so the population is the code the bundler reads.
//  - what the directive should say. This says where it must sit, not whether `client` or `server`
//    is the right one for the module.
//
// The census, because a scan is worth what it read: every file examined and every module carrying a
// directive are counted and printed. A run that read no file, or read files and found no directive
// anywhere, exits 2 - zero findings from zero directives is not a green run.
//
// --root exists so the unit spec can run this against a fixture tree instead of the repository: a
// check nobody can point at a red case is a check nobody has seen fail.
//
// Usage: node scripts/check-use-directive-first.mjs [--root <dir>] [--list]
// Exit: 0 clean, 1 a directive that is not the first statement, 2 measured nothing.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
  const at = args.indexOf(flag);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const ROOT = path.resolve(argOf("--root", path.join(new URL(".", import.meta.url).pathname, "..")));
const LIST = args.includes("--list");

const DIRECTORIES = ["apps", "packages"];
const SKIP = new Set(["node_modules", "dist", "build", ".next", ".turbo", "coverage", "out"]);
const SOURCE = /\.(ts|tsx|js|jsx|mts|cts)$/;
const NOT_SOURCE = /\.(spec|test|stories)\.(ts|tsx|js|jsx)$/;

const sourceFiles = () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (SOURCE.test(entry.name) && !NOT_SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(full);
    }
  };
  for (const dir of DIRECTORIES) {
    const full = path.join(ROOT, dir);
    if (fs.existsSync(full)) walk(full);
  }
  return files.sort();
};

// The directive a statement carries, or null. Only a bare string-literal statement counts: React
// reads the prologue that way, so anything else - a template literal, a call, an assignment - is not
// a directive at all and is not this rule's population.
const directiveOf = (statement) => {
  if (!ts.isExpressionStatement(statement)) return null;
  if (!ts.isStringLiteral(statement.expression)) return null;
  const text = statement.expression.text.trim();
  return text === "use client" || text === "use server" ? text : null;
};

// What a reader would call the statement that displaced the directive. The point of naming it is
// that the fix is "move this below the directive", so the sentence has to say which one.
const describe = (statement) => {
  if (ts.isImportDeclaration(statement)) return "an import";
  if (ts.isImportEqualsDeclaration(statement)) return "an import";
  if (ts.isExportDeclaration(statement)) return "an export";
  if (ts.isExportAssignment(statement)) return "an export";
  if (ts.isTypeAliasDeclaration(statement)) return "a type alias";
  if (ts.isInterfaceDeclaration(statement)) return "an interface";
  if (ts.isFunctionDeclaration(statement)) return "a function declaration";
  if (ts.isClassDeclaration(statement)) return "a class declaration";
  if (ts.isVariableStatement(statement)) return "a variable declaration";
  if (ts.isExpressionStatement(statement)) return "an expression statement";
  return "a statement";
};

const files = sourceFiles();
const findings = [];
let modulesWithDirective = 0;

for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  // Cheap pre-filter: the overwhelming majority of files carry no directive, and parsing all of them
  // costs seconds. A file whose text does not mention one cannot produce a finding.
  if (!/["']use (client|server)["']/.test(text)) continue;
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const at = source.statements.findIndex((statement) => directiveOf(statement) !== null);
  if (at < 0) continue;
  modulesWithDirective += 1;
  if (at === 0) continue;
  const directive = directiveOf(source.statements[at]);
  const before = source.statements[0];
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  findings.push({
    file: path.relative(ROOT, file),
    line: lineOf(source.statements[at]),
    directive,
    before: describe(before),
    beforeLine: lineOf(before),
  });
}

const list = () => {
  for (const finding of findings) {
    console.log(
      `${finding.file}:${finding.line}  D1  '${finding.directive}' is not the module's first statement - it is dead code that reads as configuration. ${finding.before} at line ${finding.beforeLine} precedes it.`,
    );
  }
};

console.log(
  `use-directive-first: read ${files.length} file(s), ${modulesWithDirective} module(s) carry a module directive, ${findings.length} finding(s)`,
);

if (files.length === 0 || modulesWithDirective === 0) {
  console.log(
    `use-directive-first: measured nothing - ${files.length} file(s) read and ${modulesWithDirective} directive module(s) found. This repository carries directives under apps/ and packages/, so a run that sees none is not looking where it thinks it is.`,
  );
  process.exit(2);
}

if (findings.length > 0) {
  list();
  process.exit(1);
}

if (LIST) console.log("use-directive-first: no finding");
