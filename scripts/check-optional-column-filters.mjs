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
// The census, because a scan is only worth what it read. Every `where:` site and every builder the
// walk meets is counted, and the ones it cannot follow - a `where:` whose value is a call, a
// variable or a spread, a builder whose body is not an object literal - are printed rather than
// passed over. They do not fail the run: a clause built some other way is out of scope on purpose,
// and a guard that reds on a legitimate builder is a guard that gets switched off. What they do is
// make the population visible, so the next builder written that way is in the output of the run
// that read it rather than in nobody's notes. A run that read no file and no clause is refused:
// zero findings from zero files is not a green run.
//
// Usage: node scripts/check-optional-column-filters.mjs [--list]
// Exit: 0 no unpaired clause and no dead allow-list entry; 1 a finding; 2 measured nothing.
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
  // The census: what the walk met, and what it could not follow.
  const unread = [];
  let filesRead = 0;
  let sites = 0;
  let clauses = 0;
  for (const file of sourceFiles()) {
    filesRead += 1;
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
    const unreadAt = (node, what) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      unread.push({ file: path.relative(ROOT, file), line: line + 1, what });
    };
    const visit = (node) => {
      if (ts.isPropertyAssignment(node) && nameOf(node.name) === "where") {
        sites += 1;
        if (ts.isObjectLiteralExpression(node.initializer)) record(node.initializer, "inline where");
        else unreadAt(node, `where: ${node.initializer.getText(sf).replace(/\s+/g, " ").slice(0, 60)}`);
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
          else unreadAt(node, `builder ${name} returns something this walk cannot read`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { findings, clauses, optional: optional.size, filesRead, sites, unread };
};

const entries = fs.existsSync(ALLOW) ? JSON.parse(fs.readFileSync(ALLOW, "utf8")).entries : [];
const { findings, clauses, optional, filesRead, sites, unread } = scan();

// Zero files or zero clauses is not a green run: it is a run that measured nothing, which is what a
// moved root, a changed extension or a walk that stopped early all look like from here.
if (filesRead === 0 || clauses === 0) {
  console.log(
    `optional-column filters: measured nothing - ${filesRead} file(s) read and ${clauses} clause(s) found, so there is no evidence here either way`,
  );
  process.exit(2);
}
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
// The skips, printed with their file and line. Not findings - a clause built another way is out of
// scope on purpose - but the population a reader has to know about to trust the number below.
if (unread.length > 0) {
  console.log(`${unread.length} site(s) this walk cannot follow, out of scope and not findings:`);
  for (const entry of unread.slice(0, 40)) console.log(`  unread: ${entry.file}:${entry.line} ${entry.what}`);
  if (unread.length > 40) console.log(`  ... and ${unread.length - 40} more`);
}
console.log(
  `optional-column filters: ${filesRead} file(s) read, ${sites} where: site(s), ${clauses} clause(s) read, ${optional} optional column name(s), ${unlisted.length} unpaired, ${used.size} acknowledged, ${dead.length} dead entr${dead.length === 1 ? "y" : "ies"}, ${unread.length} not followed`,
);
process.exit(unlisted.length > 0 || dead.length > 0 ? 1 : 0);
