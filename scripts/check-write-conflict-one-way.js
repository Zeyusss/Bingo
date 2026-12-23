#!/usr/bin/env node
// One answer to "did another writer get there first", in one place.
//
// `isWriteConflict` lived in twelve places across two services in seven rule sets, and they
// disagreed: a driver reporting code 112 or a bare TransientTransactionError label was a
// conflict to one copy and not to the next, so the same request could retry a conflict and
// then hand the same shape to code that refused it. The rules live in
// packages/utils/error-classification.ts, beside the rest of that family, and
// packages/utils/write-conflict.ts re-exports them for the importers that still ask for them
// there: one definition, fourteen importers, with the arms that were scattered between them.
// This check is what keeps a fifteenth copy from appearing.
//
// It reads source, not tests, and it looks for the ARMS rather than for a name: a local
// predicate is free to be called isRetryable, isTransient or nothing at all, and the defect is
// the classification, not the spelling. Four shapes are the rule:
//
//   WC1  a comparison against a conflict code - `x.code === "P2034"`, `x.code === 112`,
//        `String(code) === "112"`, `includes("P2034")` - outside the shared module.
//   WC2  a comparison against the driver's own spelling, `codeName === "WriteConflict"`.
//   WC3  a test for the transient label, `errorLabels.includes("TransientTransactionError")`.
//   WC4  a message test naming a conflict: a regex or a string containing "write conflict",
//        "writeconflict", "transienttransactionerror" or "deadlock".
//
// What is NOT a finding, and each is deliberate:
//  - CONSTRUCTING a conflict - `throw Object.assign(new Error(...), { code: "P2034" })` - which
//    is how a caller raises one for the retry above it. The literal is in a property
//    assignment, not in a comparison, and refusing to construct one would make the shared
//    predicate the only code allowed to say what it tests.
//  - a comment or a doc string: this parses, so prose cannot trip it.
//  - the module that owns the arms, packages/utils/error-classification.ts, and this check,
//    whose own arms are the rule rather than a copy of it. The old home, write-conflict.ts, is
//    NOT exempt: it re-exports and defines nothing, so an arm written there is a second copy
//    like anywhere else, and the spec holds that.
//  - a NON-conflict code beside one: `isUncommittedAbort` tests P2028 and "has been aborted",
//    and a connection predicate tests P1001..P2024. Neither is a conflict, and both live
//    outside the shared module on purpose - a dead socket says nothing about who won.
//
// When this fires: a file is classifying write conflicts on its own. Import isWriteConflict
// from @packages/utils/error-classification, or from @packages/utils/write-conflict, which
// re-exports it. If the new arm is genuinely not a conflict, name the
// fact it is (a connection failure, an uncommitted abort) and put it where that fact lives,
// rather than widening the conflict test.
//
// No allow-list: the tree has no legitimate second copy, so an entry would be the beginning of
// one. Advisory by default; --strict exits 1 on any finding. Run from the repo root:
//   node scripts/check-write-conflict-one-way.js [--strict] [--json]

const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const { normalise } = require("./count-guard-check");

const RULE = "WC1";
const SHARED = "packages/utils/error-classification.ts";
// The check does not read itself: its own arms ARE the rule, and a scan that flagged its own
// pattern would need an exemption for the one file that must never have one.
const SELF = "scripts/check-write-conflict-one-way.js";
const DEFAULT_ROOTS = ["apps", "packages", "scripts"];
// The extensions and the roots are one scope: scripts/ holds plain JavaScript, and a walk that
// read only .ts would claim a directory it cannot see.
const SOURCE_FILE = /\.(ts|tsx|js|mjs|cjs)$/;
const TEST_FILE = /\.(spec|test)\.(ts|tsx|js|mjs|cjs)$/;

const CONFLICT_CODES = new Set(["P2034", "112"]);
const CONFLICT_NAMES = new Set(["WriteConflict"]);
const CONFLICT_LABELS = new Set(["TransientTransactionError"]);
const CONFLICT_MESSAGE = /writeconflict|write conflict|transienttransactionerror|deadlock/i;

function walkFiles(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const next = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "fixtures") continue;
      walkFiles(next, out);
    } else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(next);
    }
  }
  return out;
}

function enclosingFnName(node) {
  let current = node.parent;
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      const init = current.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return current.name.text;
    }
    if (ts.isMethodDeclaration(current) && current.name && ts.isIdentifier(current.name)) return current.name.text;
    current = current.parent;
  }
  return "<module>";
}

function enclosingStatement(node) {
  let current = node;
  while (current && !ts.isStatement(current)) current = current.parent;
  return current;
}

// The literal a comparison or a call tests against. Numeric literals count: the fee loop compared
// `error?.code === 112`, and a rule that read only strings would have missed exactly the arm the
// driver reports most often.
const textOf = (node) => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return node.text;
  return null;
};

// The string a comparison tests against, on either side.
function comparedLiteral(binary) {
  const left = textOf(binary.left);
  if (left !== null) return left;
  return textOf(binary.right);
}

function isEquality(kind) {
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken
  );
}

function scanFile(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  const push = (node, rule, how) => {
    const statement = enclosingStatement(node);
    findings.push({
      rule,
      file,
      fn: enclosingFnName(node),
      stmt: normalise(statement ? statement.getText(source) : node.getText(source)),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      how,
    });
  };
  const visit = (node) => {
    // A comparison against a conflict code or the driver's spelling.
    if (ts.isBinaryExpression(node) && isEquality(node.operatorToken.kind)) {
      const literal = comparedLiteral(node);
      if (literal !== null) {
        if (CONFLICT_CODES.has(literal)) push(node, "WC1", `compares against ${literal}`);
        else if (CONFLICT_NAMES.has(literal)) push(node, "WC2", `compares against ${literal}`);
        else if (CONFLICT_LABELS.has(literal)) push(node, "WC3", `compares against ${literal}`);
      }
    }
    // A label or code test through a call: includes(...), has(...), indexOf(...) > -1.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (["includes", "has", "indexOf", "some", "test"].includes(method)) {
        for (const arg of node.arguments) {
          const literal = textOf(arg);
          if (literal === null) continue;
          if (CONFLICT_LABELS.has(literal)) push(node, "WC3", `${method}(${literal})`);
          else if (CONFLICT_CODES.has(literal)) push(node, "WC1", `${method}(${literal})`);
          else if (CONFLICT_MESSAGE.test(literal)) push(node, "WC4", `${method} on a conflict message`);
        }
      }
    }
    // A message test built as a regex literal.
    if (ts.isRegularExpressionLiteral(node) && CONFLICT_MESSAGE.test(node.text)) {
      push(node, "WC4", "regex on a conflict message");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

function scan({ rootDir = ".", roots = DEFAULT_ROOTS } = {}) {
  const files = [];
  for (const root of roots) {
    const full = path.join(rootDir, root);
    if (fs.existsSync(full)) walkFiles(full, files);
  }
  const findings = [];
  for (const file of files.sort()) {
    const relative = path.relative(rootDir, file);
    if (relative === SHARED || relative === SELF) continue;
    const text = fs.readFileSync(file, "utf8");
    if (!/P2034|"112"|WriteConflict|TransientTransactionError|write conflict|writeconflict|deadlock/i.test(text)) continue;
    for (const finding of scanFile(relative, text)) findings.push(finding);
  }
  return { findings };
}

function report(result, { strict = false, json = false } = {}) {
  if (json) {
    console.log(JSON.stringify({ found: result.findings.length, findings: result.findings }, null, 2));
  } else {
    for (const finding of result.findings) {
      console.log(`  ${finding.rule}  ${finding.file}:${finding.line} in ${finding.fn} (${finding.how})`);
      console.log(`      ${finding.stmt.slice(0, 200)}`);
    }
    console.log(
      `write-conflict arms outside ${SHARED}: ${result.findings.length} found`
    );
  }
  if (strict && result.findings.length) return 1;
  return 0;
}

module.exports = { scan, scanFile, report, RULE, SHARED };

if (require.main === module) {
  const argv = process.argv.slice(2);
  process.exit(report(scan(), { strict: argv.includes("--strict"), json: argv.includes("--json") }));
}
