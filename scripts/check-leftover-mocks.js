#!/usr/bin/env node
// A count assertion on a mock that survives from one case into the next is a green with nothing in it.
//
// The class cost two rounds on one pull (#3184): a case asserted `toHaveBeenCalledTimes(1)` on a
// `jest.mock` factory object, the case above it had already called that mock once, and the assertion was
// satisfied the instant it was read - before the case's own request went out. The suite was green and the
// case was proving nothing. Then the fix's own comment claimed a "count read before the click" that did
// not exist, which is the same defect in prose.
//
// `jest.unit.config.js` sets no `clearMocks`, `resetMocks` or `restoreMocks`, so nothing clears a mock
// between cases unless the file does it. That is the whole predicate:
//
//   a `toHaveBeenCalledTimes` whose receiver is bound at MODULE scope, in a file that
//   (a) never calls `jest.clearAllMocks()` or `jest.resetAllMocks()`,
//   (b) never calls `mockClear()`/`mockReset()` on that receiver, and
//   (c) has no top-level `beforeEach` that re-creates it.
//
// A receiver inside a case - a `const http = { ... }` in the `it`, a `jest.fn()` in a helper the case
// calls - is fresh per case by construction and is not a finding. The walk is the syntax tree rather
// than the text, so a mock named in a comment or a string is not a receiver.
//
// It reads and does not judge: a file that clears between cases passes, whatever else it does.
//
//   node scripts/check-leftover-mocks.js            # the tree
//   node scripts/check-leftover-mocks.js --root DIR # a tree, for a case
//   node scripts/check-leftover-mocks.js --json
//
// Exit 0 clean, 1 a finding, 2 the walk read no spec at all - a broken root must not read as a pass.
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOTS = ["tests/unit", "tests/integration"];

// The three sites the walk found on the tree it was written against. Each is a count assertion on a
// module-scope mock in a file that clears nothing, so the guard's claim is true of them: they are
// declared rather than fixed here, because fixing them is a change to how three suites set up their
// cases and that is its own row. A declaration that matches no finding is a finding in its own right -
// an allowance that outlives its site is how a guard quietly stops covering what it names.
const DECLARED = [
  {
    file: "tests/unit/order-expiry-decision.spec.ts",
    receiver: "cancelClaim",
    call: "toHaveBeenCalledTimes",
    why: "One call per case and the count asserted is 1, so a leaked call from the case above would read as 2 and red rather than pass. Declared until the file clears its mocks: the guard cannot see that, and a red on a site that fails safe is the kind of red that gets a guard switched off.",
  },
  {
    file: "tests/unit/order-expiry-decision.spec.ts",
    receiver: "release",
    call: "toHaveBeenCalledTimes",
    why: "The same file and the same shape as cancelClaim: the case asserts 1 and compares invocation order against the other mock, so a leftover call would break the order comparison before it flattered the count.",
  },
  {
    file: "tests/unit/user-events-write-retry.spec.ts",
    receiver: "mockAdmin",
    call: "toHaveBeenCalledTimes",
    why: "The kafka admin double, module scope, no clearing in the file. The count is asserted as 1 in the case that makes the one call, so a leak shows as 2. Declared for the same reason as the pair above.",
  },
];
const IS_SPEC = (name) => /\.(?:spec|test)\.[jt]sx?$/.test(name) || name.includes("/__tests__/");

const walkFiles = (root, dir, out = []) => {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "fixtures") continue;
      walkFiles(root, rel, out);
    } else if (IS_SPEC(entry.name)) {
      out.push(rel);
    }
  }
  return out;
};

// The names bound at module scope: imports, and every top-level `const`/`let`/`var`, destructured or not.
const moduleBindings = (sf) => {
  const names = new Set();
  const add = (name) => {
    if (ts.isIdentifier(name)) names.add(name.text);
  };
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause) {
      const clause = statement.importClause;
      if (clause.name) add(clause.name);
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) add(named.name);
      if (named && ts.isNamedImports(named)) for (const element of named.elements) add(element.name);
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      if (ts.isObjectBindingPattern(declaration.name) || ts.isArrayBindingPattern(declaration.name)) {
        for (const element of declaration.name.elements) {
          if (ts.isBindingElement(element)) add(element.name);
        }
      }
    }
  }
  return names;
};

// The root identifier of a receiver: `http` for `http.delete`, `getMock` for `getMock`.
const rootOf = (expression) => {
  let node = expression;
  while (node && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) node = node.expression;
  return node && ts.isIdentifier(node) ? node.text : null;
};

const analyse = (fileName, text) => {
  const sf = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const moduleScope = moduleBindings(sf);
  let clearsAll = false;
  const cleared = new Set();
  const recreated = new Set();

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      const root = ts.isPropertyAccessExpression(callee) ? rootOf(callee) : null;
      if (name === "clearAllMocks" || name === "resetAllMocks") clearsAll = true;
      if ((name === "mockClear" || name === "mockReset") && root) cleared.add(root);
      // A top-level `beforeEach` that assigns the receiver re-creates it for every case, which is the
      // arm that keeps a file like tests/unit/log-viewer-socket-lifecycle.spec.tsx clean: its spy is
      // declared at module scope and assigned a fresh `jest.spyOn` in a beforeEach.
      const topLevel = node.parent && ts.isExpressionStatement(node.parent) && node.parent.parent === sf;
      if (ts.isIdentifier(callee) && callee.text === "beforeEach" && topLevel) {
        const markAssignments = (inner) => {
          if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const left = rootOf(inner.left);
            if (left) recreated.add(left);
          }
          ts.forEachChild(inner, markAssignments);
        };
        for (const argument of node.arguments ?? []) markAssignments(argument);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const findings = [];
  const check = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      if (name === "toHaveBeenCalledTimes" || name === "toHaveBeenNthCalledWith" || name === "toHaveBeenLastCalledWith") {
        // Two spellings, and the common one is the second: `expect(mock).toHaveBeenCalledTimes(1)`
        // puts the receiver inside `expect`, so the assertion's object is the `expect` call and the
        // mock is its argument. Reading only the first spelling would have found nothing in the file
        // the defect was reported from.
        const receiver = node.expression.expression;
        const target =
          ts.isCallExpression(receiver) && ts.isIdentifier(receiver.expression) && receiver.expression.text === "expect"
            ? receiver.arguments[0]
            : receiver;
        const root = target ? rootOf(target) : null;
        if (root && moduleScope.has(root) && !clearsAll && !cleared.has(root) && !recreated.has(root)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          findings.push({
            file: fileName,
            line: line + 1,
            receiver: root,
            call: name,
            text: node.getText(sf).split("\n")[0].slice(0, 120),
          });
        }
      }
    }
    ts.forEachChild(node, check);
  };
  check(sf);
  return findings;
};

const main = () => {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf("--root");
  const root = path.resolve(rootIndex === -1 ? path.join(__dirname, "..") : args[rootIndex + 1]);
  const json = args.includes("--json");
  const files = ROOTS.flatMap((dir) => walkFiles(root, dir)).sort();
  if (files.length === 0) {
    console.error(`leftover-mocks: no spec under ${ROOTS.join(", ")} in ${root} - a walk that read nothing has judged nothing.`);
    process.exit(2);
  }
  const found = files.flatMap((file) => analyse(file, fs.readFileSync(path.join(root, file), "utf8")));
  const declared = new Set(DECLARED.map((entry) => `${entry.file}:${entry.receiver}:${entry.call}`));
  const findings = found.filter((finding) => !declared.has(`${finding.file}:${finding.receiver}:${finding.call}`));
  let stale = false;
  for (const entry of DECLARED) {
    if (!found.some((finding) => `${finding.file}:${finding.receiver}:${finding.call}` === `${entry.file}:${entry.receiver}:${entry.call}`)) {
      console.error(
        `leftover-mocks: the declaration for ${entry.file} ${entry.receiver}.${entry.call} matches no finding. An allowance that outlives its site is a guard that stopped covering it: remove the entry, or find what moved.`,
      );
      stale = true;
    }
  }
  if (json) {
    console.log(JSON.stringify({ files: files.length, findings }, null, 2));
  } else {
    for (const finding of findings) {
      console.log(`${finding.file}:${finding.line}  ${finding.receiver}.${finding.call}  ${finding.text}`);
    }
    console.log(
      `leftover-mocks: ${findings.length} finding(s) in ${files.length} spec file(s). ` +
        `A count assertion on a module-scope mock needs the file to clear it: jest.clearAllMocks() in a beforeEach, ${"mockClear()"} on the mock, or a beforeEach that re-creates it.`,
    );
  }
  // The allowance's finding has to reach the exit code, and `process.exit(<expression>)` replaces the
  // code `process.exitCode` was given rather than keeping the worse of the two. The first form of this
  // line set `process.exitCode = 1` inside the loop and then exited on `findings.length`, so a stale
  // declaration printed "matches no finding" and the run still exited 0 - measured on #3191: a fixture
  // with one clean spec and none of the declared files printed all three lines and passed. That is the
  // one day the allowance matters: a declared site gets fixed, the entry goes stale, and nothing says so.
  process.exitCode = (stale || findings.length > 0) ? 1 : 0;
};

module.exports = { analyse, moduleBindings, rootOf };

if (require.main === module) main();
