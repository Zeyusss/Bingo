#!/usr/bin/env node
// The one early return in `raiseRefundedMinorToTotal` asks two questions, and it has
// to keep asking both.
//
// `refundSettledMinor` is the money that actually moved back, and `refundedMinor` is
// what the order has committed. They are different columns that agree on a healthy
// row and drift on a real one: a case decision can reserve the whole order, which
// raises `refundedMinor` to the total with no money moving, and a provider refund of
// the whole charge can then arrive against it. On that row the column needs nothing
// and the marker needs everything.
//
// The early return used to fire on the column alone (`differenceMinor === 0`), which
// skipped exactly that row: the caller marked the order refunded, the marker stayed at
// nothing, and the log said no settlement had happened. #1938 changed the return to ask
// both questions. Nothing fails if a later edit simplifies it back - the case that pins
// the shape is an integration case that needs a real server and does not run in the
// unit set - so this reads the source instead.
//
// It reads it as a SYNTAX TREE, not as text. Two earlier versions of this file matched
// strings, and each failed in its own direction: the first anchored the region on the
// bare word `updateMany`, so a comment above the return ended the region early and the
// scan printed clean over the defect it exists to catch; the second anchored on
// `orders.updateMany(`, so a comment naming the call by its full name red it on correct
// code. A guard that reds on a comment is a guard the next person disables. So:
//
//   RAISE1  a `return { ok: true }` before the write whose enclosing `if` does not name
//           BOTH `differenceMinor` and `movedMinor`. The finding prints the line, the
//           condition it read, and which name is missing.
//   RAISE2  a `return { ok: true }` before the write with no enclosing `if` - it is not
//           guarded by anything this scan can see.
//   RAISE0  the function and its write were found and the region before the write held
//           no `return { ok: true }` at all. A scan that reads nothing has not found
//           nothing wrong; it has stopped looking.
//   PARSE   the file did not parse. It exits 2 with the parser's own message, because a
//           scan that cannot read its subject has no result to report.
//
// The clean line prints how many early returns it read, so a reader can tell a real pass
// from a scan that stopped looking.
//
// NOT COVERED, deliberately:
//  - the function's own success return, after the write. Only the returns BEFORE the
//    write are early returns: they are the ones that decide whether any money is
//    recorded, and the return after it reports what the write did.
//  - any other function. `refundRecord` and the arms that call this one have their own
//    figures and their own rows.
//  - what the values MEAN at runtime. This reads the condition's text from the tree: a
//    later edit that keeps both names and inverts one of them passes here, and that edit
//    is a behaviour change a case has to catch, not a scan.
//
//   node scripts/check-raise-early-return.js [--file <path>] [--json]
//
// Exit: 0 clean, 1 a finding, 2 the scan could not run.
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.join(__dirname, "..");
const TARGET = "apps/order-service/src/utils/order-refund-record.ts";
const FUNCTION = "raiseRefundedMinorToTotal";
const BOTH = ["differenceMinor", "movedMinor"];

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const fileAt = argv.indexOf("--file");
const target = fileAt >= 0 ? argv[fileAt + 1] : path.join(ROOT, TARGET);
if (fileAt >= 0 && !argv[fileAt + 1]) {
  process.stderr.write("check-raise-early-return: --file needs a path\n");
  process.exit(2);
}

let source;
try {
  source = fs.readFileSync(target, "utf8");
} catch (error) {
  process.stderr.write(`check-raise-early-return: cannot read ${target}: ${error.message}\n`);
  process.exit(2);
}

const shown = path.relative(ROOT, target) || target;
const sourceFile = ts.createSourceFile(target, source, ts.ScriptTarget.Latest, true);
// A file that does not parse has no tree to read. `parseDiagnostics` is the parser's own
// list; the message goes out as it comes, so the reader sees what the parser saw.
const parseDiagnostics = sourceFile.parseDiagnostics ?? [];
if (parseDiagnostics.length > 0) {
  const first = parseDiagnostics[0];
  const where = first.start === undefined ? "" : `:${sourceFile.getLineAndCharacterOfPosition(first.start).line + 1}`;
  process.stderr.write(
    `check-raise-early-return: ${shown}${where} did not parse, so this scan has no result: ${ts.flattenDiagnosticMessageText(first.messageText, " ")}\n`,
  );
  process.exit(2);
}

/** The arrow function's body for the named const, or null. */
const bodyOf = (name) => {
  let found = null;
  const visit = (node) => {
    if (
      found === null &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      node.initializer.body &&
      ts.isBlock(node.initializer.body)
    ) {
      found = node.initializer.body;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
};

/** The first `orders.updateMany(...)` call inside the body, by the tree. */
const writeOf = (body) => {
  let found = null;
  const visit = (node) => {
    if (found !== null) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "updateMany" &&
      // `orders.updateMany(` or `input.tx.orders.updateMany(` - the delegate is what
      // names the write, not the handle it hangs off.
      /(^|\.)orders$/.test(node.expression.expression.getText(sourceFile))
    ) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
};

const body = bodyOf(FUNCTION);
if (!body) {
  process.stderr.write(
    `check-raise-early-return: could not find \`${FUNCTION}\` with a block body in ${shown}. This scan reads that one function; if it was renamed, change the scan with it rather than letting it pass.\n`,
  );
  process.exit(2);
}

const write = writeOf(body);
if (!write) {
  process.stderr.write(
    `check-raise-early-return: found \`${FUNCTION}\` in ${shown} but not its \`orders.updateMany(\` write, so there is no early-return region to read.\n`,
  );
  process.exit(2);
}

const findings = [];
const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
const textOf = (node) => source.split("\n")[lineOf(node) - 1].trim();

/** The nearest enclosing `if` statement, walking the tree rather than the text. */
const enclosingIf = (node) => {
  let current = node.parent;
  while (current && current !== body) {
    if (ts.isIfStatement(current)) return current;
    current = current.parent;
  }
  return null;
};

const isOkReturn = (node) => {
  if (!ts.isReturnStatement(node) || !node.expression || !ts.isObjectLiteralExpression(node.expression)) return false;
  return node.expression.properties.some(
    (property) =>
      ts.isPropertyAssignment(property) &&
      property.name &&
      property.name.getText(sourceFile) === "ok" &&
      property.initializer.kind === ts.SyntaxKind.TrueKeyword,
  );
};

let read = 0;
const visit = (node) => {
  if (node.getStart(sourceFile) >= write.getStart(sourceFile)) return;
  if (isOkReturn(node)) {
    read += 1;
    const guard = enclosingIf(node);
    if (!guard) {
      findings.push({
        code: "RAISE2",
        line: lineOf(node),
        text: textOf(node),
        message: "a `return { ok: true }` before the write has no enclosing `if`, so nothing guards it",
      });
    } else {
      const condition = guard.expression.getText(sourceFile);
      const missing = BOTH.filter((name) => !condition.includes(name));
      if (missing.length > 0) {
        findings.push({
          code: "RAISE1",
          line: lineOf(node),
          text: textOf(node),
          condition,
          message: `guarded by \`${condition}\`, which does not name ${missing.join(" and ")}`,
        });
      }
    }
  }
  ts.forEachChild(node, visit);
};
visit(body);

if (read === 0) {
  findings.push({
    code: "RAISE0",
    line: lineOf(write),
    text: textOf(write),
    message:
      "the function and its `orders.updateMany(` write were found, and the region before the write holds no `return { ok: true }` - a scan that reads nothing has not found nothing wrong",
  });
}

if (json) {
  process.stdout.write(
    `${JSON.stringify({ file: target, function: FUNCTION, earlyReturnsRead: read, findings }, null, 2)}\n`,
  );
} else if (findings.length === 0) {
  process.stdout.write(
    `check-raise-early-return: ${read} early return(s) read - every \`return { ok: true }\` in ${FUNCTION} before the write is guarded by a condition naming ${BOTH.join(" and ")} (${shown})\n`,
  );
} else {
  for (const finding of findings) {
    process.stdout.write(
      `check-raise-early-return: ${finding.code} ${shown}:${finding.line} ${finding.message}\n` +
        `    ${finding.text}\n`,
    );
  }
  process.stdout.write(
    `check-raise-early-return: ${findings.length} finding(s). The early return exists so a row whose column is at the total and whose marker is not still records the money; a return that asks one question is the defect #1938 fixed.\n`,
  );
}
process.exit(findings.length === 0 ? 0 : 1);
