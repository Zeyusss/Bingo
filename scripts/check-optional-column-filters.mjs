#!/usr/bin/env node
// A filter that spells an absent value as `null` matches nothing on a row where the field was
// never written. Measured on a real mongod against a fresh order carrying no refundStatus key:
// `{ refundStatus: null }`, `{ refundStatus: { notIn: [...] } }` and the NOT form each matched 0
// rows, and only `{ refundStatus: { isSet: false } }` matched. A wrong filter shape on an optional
// column does not throw - it selects nothing and the feature silently does nothing - so the
// convention is that a null on an optional column is paired, in the same clause, with an isSet
// arm, or the absence comes from unset().
//
// tests/unit/optional-column-filters.spec.ts proves the paired shapes against a real database, but
// it is opt-in by import: a builder that nobody registers is not covered, and nothing fails when a
// new one stays out. This is the enforcement: it reads the tree and fails on a clause that carries
// a bare null for an optional column with no isSet:false arm beside it.
//
// Two populations, because the inline scan alone misses the population the spec covers: every
// `where:` object literal in apps/ and packages/, and the clause an exported *Where builder
// returns - the caller writes `where: buildX(...)`, so the builder's body is never a `where:`
// literal in the file it lives in.
//
// Optional columns come from prisma/schema.prisma, so the list is the schema's rather than a copy.
//
// What it does not cover, said here so nobody assumes otherwise: a clause built some other way - a
// spread, a helper that returns a partial, a raw command - is invisible to it, the same limit the
// freeze-read guard carries. A null that arrives through a variable, or as one arm of a ternary
// (`field: input.x ? null : value`), is invisible too: this reads a property written as `null` and
// nothing else. It reads the source and runs nothing.
//
// Usage: node scripts/check-optional-column-filters.mjs [--list]
// Exit: 0 no unpaired clause and no dead allow-list entry; 1 a finding.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";

const require = createRequire(import.meta.url);
const ts = require("typescript");

// --root and --allow exist so the unit spec can run this against a fixture tree instead of the
// repo: a check nobody can point at a red case is a check nobody has seen fail.
const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
  const at = args.indexOf(flag);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const ROOT = path.resolve(argOf("--root", path.join(new URL(".", import.meta.url).pathname, "..")));
const ALLOW = path.resolve(argOf("--allow", path.join(ROOT, "scripts/optional-column-filters.allow.json")));

const optionalColumns = () => {
  const names = new Set();
  for (const line of fs.readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8").split("\n")) {
    const match = /^\s*(\w+)\s+[\w[\]]+\?/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
};

const sourceFiles = () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", ".next", "coverage"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts") && !entry.name.endsWith(".d.ts")) files.push(full);
    }
  };
  for (const dir of ["apps", "packages"]) {
    if (fs.existsSync(path.join(ROOT, dir))) walk(path.join(ROOT, dir));
  }
  return files;
};

// A hash of the function a finding sits in, over the body with comments stripped and whitespace
// normalised, so an entry survives a moved line and dies when the function around it changes. Same
// recipe as the count guard's fnHash, for the same reason: a line number is not an identity.
const fnHashOf = (text) => {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  return createHash("sha256").update(stripped.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
};

const nameOf = (node) =>
  node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : null;

const enclosingFunction = (node) => {
  let first = null;
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at) || ts.isArrowFunction(at) || ts.isMethodDeclaration(at)) {
      if (!first) first = at;
      // The nearest named function is the one a reader can find: an anonymous callback inside a
      // handler names nothing, and the hash alone does not tell them where to look.
      if (at.name && nameOf(at.name)) return at;
    }
  }
  return first;
};

const clauseFindings = (sf, literal, optional) => {
  const nulls = new Set();
  const paired = new Set();
  const scan = (node) => {
    if (ts.isPropertyAssignment(node)) {
      const field = nameOf(node.name);
      if (field && node.initializer && node.initializer.kind === ts.SyntaxKind.NullKeyword) nulls.add(field);
      if (field && ts.isObjectLiteralExpression(node.initializer)) {
        for (const property of node.initializer.properties) {
          if (ts.isPropertyAssignment(property) && nameOf(property.name) === "isSet" && property.initializer.getText(sf) === "false") paired.add(field);
        }
      }
    }
    ts.forEachChild(node, scan);
  };
  scan(literal);
  return [...nulls].filter((field) => optional.has(field) && !paired.has(field));
};

const scan = () => {
  const optional = optionalColumns();
  const findings = [];
  let clauses = 0;
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const record = (literal, kind) => {
      clauses += 1;
      const fields = clauseFindings(sf, literal, optional);
      if (fields.length === 0) return;
      const fn = enclosingFunction(literal);
      const { line } = sf.getLineAndCharacterOfPosition(literal.getStart(sf));
      for (const field of fields) {
        findings.push({
          file: path.relative(ROOT, file),
          field,
          kind,
          line: line + 1,
          fn: fn && fn.name ? nameOf(fn.name) : "(anonymous)",
          fnHash: fnHashOf(fn ? fn.getText(sf) : literal.getText(sf)),
        });
      }
    };
    const visit = (node) => {
      if (ts.isPropertyAssignment(node) && nameOf(node.name) === "where" && ts.isObjectLiteralExpression(node.initializer)) {
        record(node.initializer, "inline where");
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const name = nameOf(node.name);
        const fn = node.initializer;
        if (name && /Where$/.test(name) && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          const body = fn.body;
          let literal = null;
          if (ts.isObjectLiteralExpression(body)) literal = body;
          else if (ts.isParenthesizedExpression(body) && ts.isObjectLiteralExpression(body.expression)) literal = body.expression;
          else if (ts.isBlock(body)) {
            const ret = body.statements.find((statement) => ts.isReturnStatement(statement) && statement.expression && ts.isObjectLiteralExpression(statement.expression));
            if (ret) literal = ret.expression;
          }
          if (literal) record(literal, `builder ${name}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { findings, clauses, optional: optional.size };
};

const entries = fs.existsSync(ALLOW) ? JSON.parse(fs.readFileSync(ALLOW, "utf8")).entries : [];
const { findings, clauses, optional } = scan();
const used = new Set();
const unlisted = [];
for (const finding of findings) {
  const index = entries.findIndex((entry, at) => !used.has(at) && entry.file === finding.file && entry.field === finding.field && entry.fnHash === finding.fnHash);
  if (index >= 0) {
    used.add(index);
    console.log(`acknowledged: ${finding.file}:${finding.line} ${finding.field} (${finding.kind}) - ${entries[index].reason}`);
    continue;
  }
  unlisted.push(finding);
}
for (const finding of unlisted) {
  console.log(`unpaired null: ${finding.file}:${finding.line} field ${finding.field} (${finding.kind}) in ${finding.fn}, fnHash ${finding.fnHash}`);
}
const dead = entries.filter((entry, at) => !used.has(at));
for (const entry of dead) console.log(`dead allow-list entry: ${entry.file} field ${entry.field} fnHash ${entry.fnHash} - it matches no clause, so it reassures a reader about a filter that is gone or was never there`);
console.log(`optional-column filters: ${clauses} clause(s) read, ${optional} optional column name(s), ${unlisted.length} unpaired, ${used.size} acknowledged, ${dead.length} dead entr${dead.length === 1 ? "y" : "ies"}`);
process.exit(unlisted.length > 0 || dead.length > 0 ? 1 : 0);
