#!/usr/bin/env node
// The order's settled refund figure has one writer with two arms, and nothing else
// writes it.
//
// `refundSettledMinor` is the money that actually moved back, and every reader that
// prices a payout, a reopen or a wallet figure reads it. Its design rests on one
// property: the figure rises only through `settledMarkerFor` and falls only through
// `lowerSettledMarkerForFailedRefund`, and no other code writes it. Two arms, not two
// writes - it starts the figure on a row that has none and increments it on a row that
// has one - and both live in the same function, which is why the allow-list below has
// one entry per arm and the property is still "one place".
//
// The lowering is the second writer, and it is allow-listed rather than tolerated: it
// exists because a card refund starts as succeeded and can fail minutes later, so a
// marker that could only rise kept counting money that never arrived. It has one arm,
// it writes a value it read inside the caller's transaction under a compare-and-set on
// that value, and it never decrements - a decrement cannot express the floor at zero,
// and money that was never added must not be subtracted. That property is true until
// somebody adds a write in a file that has no reason to know the rule exists - which is
// how the latching defect happened, when a marker that was meant to record money that
// moved kept a figure nothing could clear.
//
// So this reads the source, not the tests, and it fails when a write appears anywhere
// but that one writer:
//
//   SM1  a property assignment named `refundSettledMinor` that writes the column -
//        it carries a Mongo update operator, or it sits under a data-shaped key of a
//        write call (`data`, `create`, `update`, `u`, `$set`, `$inc`, `updates`,
//        `$unset`), or it is bound to a variable that reaches such a call in the same
//        file, passed directly or spread.
//
// A select (`refundSettledMinor: true`) is a read. So is a value handed to a function
// that does not write - `settledMinorOf({ refundSettledMinor: ... })` in orders.ts is
// the live example, and flagging it would teach the next reader to ignore the check.
//
// NOT COVERED, deliberately, rather than left implied:
//  - a patch object built in one file and spread into a write in another file. That is
//    data flow across files, and following it needs a resolver this check does not
//    have; the same class as the money guard's "a where built into a variable first".
//  - a write through a helper that takes the field as an argument and builds the data
//    object itself: the property assignment is then in the helper, which this reads,
//    but the *decision* to write is not visible here. Reading the helper's callers is
//    a different rule.
//  - computed keys (`{ [FIELD]: ... }`), which no site uses and which no reader could
//    grep for either.
//  - the value itself: this says where the column may be written, not what may be
//    written to it. A wrong figure at the allowed site is the money guard's business,
//    and a wrong figure anywhere else cannot happen if this is green.
//
// Allow-list: the one writer's two arms, one entry each, keyed on the file, the
// enclosing function and the whole normalised statement - not on the file or the
// function alone, so a third write inside the same function is a finding rather than
// something an entry quietly covers. An entry that matches nothing is a problem and the
// run fails, which is what makes an edit to either arm show up here instead of passing
// as silence.
//
// Advisory by default; --strict exits 1 on an unlisted write. Run from the repo root:
//   node scripts/check-settled-marker-one-way.js [--strict] [--json]

const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const { normalise } = require("./count-guard-check");

const RULE = "SM1";
const FIELD = "refundSettledMinor";
const DEFAULT_ROOTS = ["apps", "packages"];

const WRITE_CALLEES = new Set([
  "update",
  "updateMany",
  "updateOne",
  "create",
  "createMany",
  "upsert",
  "findOneAndUpdate",
  "findOneAndReplace",
  "$runCommandRaw",
]);

const WRITE_KEYS = new Set(["data", "create", "update", "u", "$set", "$inc", "updates", "$unset"]);

const OPERATORS = /^(decrement|increment|set|multiply|divide|push)$/;

const ALLOW = [
  {
    rule: RULE,
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "settledMarkerFor",
    stmt:
      'return { data: { refundSettledMinor: { increment: input.amountMovedMinor }, ...stamp, ...idClaim, }, moved, settledMinor: Math.max(0, Math.round(Number(input.currentMarker ?? 0))) + Math.max(0, Math.round(Number(input.amountMovedMinor ?? 0))), };',
    reason:
      "The writer's increment arm, and the reason this check exists. It sends the figure inside `data`, and the stamp beside it is conditional on whether that figure moved (`stamp` is empty on an increment of zero), so this arm decides the date as well as the money - which is why the zero-increment case belongs to this function rather than to its nine callers. It raises the marker by what moved and never to a total, and a raise anywhere else is a defect: it would let the figure rise for money that did not move, which is the latching shape the per-case reopen refusal exists to survive. The one other writer allowed at all is the lowering below, and it can only take money off - it cannot raise the figure, which is what this arm is the guard on.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "settledMarkerFor",
    stmt:
      'return { data: { refundSettledMinor: absolute, ...stamp, ...idClaim }, moved, settledMinor: Math.max(0, Math.round(Number(absolute ?? 0))), };',
    reason:
      "The same writer's other arm - the markerless row, where the figure starts at the committed total if the status already says the refund settled and at this write's own amount otherwise - and its own entry rather than one entry covering the function. A third write inside this function would match neither statement, which is the point of keying on the statement and not on the function. The figure moved into `absolute` when the caller's claim started naming what this write leaves rather than what a re-read shows; the entry follows the figure through that binding, and the statement still sets the marker and nothing else.",
  },
  {
    rule: RULE,
    file: "apps/order-service/src/utils/order-refund-record.ts",
    fn: "lowerSettledMarkerForFailedRefund",
    stmt:
      "const written = await input.tx.orders.updateMany({ where: { id: input.orderId, // The figure read in this transaction. Movements are only ever appended by a write that moves // the marker, so this pins the account as well as the number: an append landing in between // moves the figure and this write misses rather than dropping the entry it did not see. refundSettledMinor: marker, ...(namedInIds ? { refundSettledIds: { has: input.refundId } } : {}), // A release that only takes a drift key off the legacy list still sets that list, so the same // pin applies: the key it is about to remove has to still be there. ...(!namedInIds && keyOnLegacyList ? { refundSettledIds: { has: releasedDriftKey } } : {}), // And the list this deploy actually writes the episode to. Pinning the wrong list is not a // weaker guard, it is a write that can never land: the row carries the key, the where asks for // it somewhere it is not, and the release answers `conflict` for ever while the marker stays // where it was. ...(keyOnAttributedList ? { refundAttributedDriftKeys: { has: releasedDriftKey } } : {}), }, data: { refundSettledMinor: lowered, ...(matched ? { refundSettledMovements: { set: remaining } } : {}), // The provider's own id comes off its list only when it was on it; a movement counted from a // figure never was, and pulling an id that is not there would be a claim about a write that // did not happen. // Written whenever the id was on the list, which now includes the case where the only thing // coming off it is a drift key a pre-deploy row kept there. ...(namedInIds || keyOnLegacyList ? { refundSettledIds: { set: remainingIds } } : {}), ...(keyOnAttributedList ? { refundAttributedDriftKeys: { set: remainingDriftKeys } } : {}), refundFailedIds: { push: input.refundId }, updatedAt: input.now ?? new Date(), }, });",
    reason:
      "The one write that may take money back off the marker, and the only reason a second writer is allowed at all: a card refund the provider created as succeeded can fail minutes later, and a figure that could only rise kept counting money that never arrived. It writes a value it read inside the caller's transaction, guarded on that value and on the refund's own id, so a second delivery of the same failure matches nothing; it floors at zero rather than decrementing, and the tombstone it pushes in the same write is what stops the refund being counted again. Re-read on 2026-12-16 because the write changed: the settled id list was taken off with `pull`, which Prisma's Mongo String[] does not support, so the write threw `Unknown argument pull` on every row that still carried an id and the marker never lowered. It now sets the list it read minus that id, under the same two pins - the figure read in this transaction and the id being present - so an append landing in between still misses rather than being dropped, and nothing about what the write is allowed to do has widened. Re-read on 2026-12-23, when the drift release began carrying an episode key: the write now pins two lists and sets two, each only when the key was actually on it. `refundSettledIds` is the legacy list a pre-deploy row kept its drift key on, and `refundAttributedDriftKeys` is the list this deploy writes; a pin that names the list the key is not on can never match, which is exactly how the first head of that cut answered `conflict` for ever on a row it should have released. Each half is written only when its own list carries the key, so a release that touches one leaves the other alone.",
  },
];

// ---------------------------------------------------------------------------
// Reading a file
// ---------------------------------------------------------------------------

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
    } else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)) {
      out.push(next);
    }
  }
  return out;
}

const calleeName = (call) => {
  const expression = call.expression;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isIdentifier(expression)) return expression.text;
  return "";
};

const propKey = (node) =>
  ts.isIdentifier(node.name) ? node.name.text : ts.isStringLiteral(node.name) ? node.name.text : "";

function enclosingFnName(node) {
  let current = node.parent;
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      const init = current.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return current.name.text;
    }
    if (ts.isMethodDeclaration(current) && current.name && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
    current = current.parent;
  }
  return "<module>";
}

function enclosingStatement(node) {
  let current = node;
  while (current && !ts.isStatement(current)) current = current.parent;
  return current;
}

// The identifier an object literal is bound to, when it is bound to one in this file.
function boundName(prop) {
  let current = prop.parent;
  while (current) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text;
    if (ts.isCallExpression(current) || ts.isStatement(current)) return null;
    current = current.parent;
  }
  return null;
}

const unwrap = (node) => {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression?.(current))
  ) {
    current = current.expression;
  }
  return current;
};

// Is this property inside an object an arrow function returns as its body?
function returnedFromArrow(prop) {
  let literal = prop;
  while (literal && !ts.isObjectLiteralExpression(literal)) literal = literal.parent;
  if (!literal) return false;
  let up = literal.parent;
  while (up && (ts.isParenthesizedExpression(up) || ts.isAsExpression(up))) up = up.parent;
  return Boolean(up && ts.isArrowFunction(up) && unwrap(up.body) === literal);
}

// Does this property assignment write the column where it stands?
function inlineWrite(prop) {
  if (returnedFromArrow(prop)) return "returned patch";
  const value = prop.initializer;
  if (value && ts.isObjectLiteralExpression(value)) {
    for (const inner of value.properties) {
      if (ts.isPropertyAssignment(inner) && OPERATORS.test(propKey(inner))) return `operator ${propKey(inner)}`;
    }
  }
  let current = prop.parent;
  let viaKey = null;
  while (current) {
    // A function that returns a patch is a write the caller performs: settledMarkerFor
    // itself is that shape, and its result is spread into `data` by every caller. The
    // decision is visible here and the spread is not, so this is the place to catch it.
    if (ts.isReturnStatement(current)) return "returned patch";
    if (ts.isCallExpression(current)) {
      const name = calleeName(current);
      return WRITE_CALLEES.has(name) && viaKey ? `${name} via ${viaKey}` : null;
    }
    if (ts.isPropertyAssignment(current) && current !== prop && WRITE_KEYS.has(propKey(current))) {
      viaKey = propKey(current);
    }
    current = current.parent;
  }
  return null;
}

// Does a write call in this file carry `name` as its data, directly or spread?
function reachesWrite(source, name) {
  let hit = null;
  const visit = (node) => {
    if (hit) return;
    if (ts.isCallExpression(node) && WRITE_CALLEES.has(calleeName(node))) {
      for (const arg of node.arguments) {
        if (!ts.isObjectLiteralExpression(arg)) continue;
        for (const prop of arg.properties) {
          if (!(ts.isPropertyAssignment(prop) && WRITE_KEYS.has(propKey(prop)))) continue;
          const value = prop.initializer;
          if (ts.isIdentifier(value) && value.text === name) {
            hit = `${calleeName(node)} via ${propKey(prop)}`;
            return;
          }
          if (ts.isObjectLiteralExpression(value)) {
            for (const inner of value.properties) {
              if (ts.isSpreadAssignment(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === name) {
                hit = `${calleeName(node)} via ${propKey(prop)} spread`;
                return;
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hit;
}

function scanFile(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && propKey(node) === FIELD) {
      const value = node.initializer;
      const isSelect = value && value.kind === ts.SyntaxKind.TrueKeyword;
      if (!isSelect) {
        let how = inlineWrite(node);
        if (!how) {
          const name = boundName(node);
          if (name) how = reachesWrite(source, name);
        }
        if (how) {
          const statement = enclosingStatement(node);
          findings.push({
            rule: RULE,
            file,
            fn: enclosingFnName(node),
            stmt: normalise(statement ? statement.getText(source) : node.getText(source)),
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            how,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

// ---------------------------------------------------------------------------
// Scanning and reporting
// ---------------------------------------------------------------------------

function scan({ rootDir = ".", roots = DEFAULT_ROOTS, allow = ALLOW } = {}) {
  const files = [];
  for (const root of roots) {
    const full = path.join(rootDir, root);
    if (fs.existsSync(full)) walkFiles(full, files);
  }
  const findings = [];
  for (const file of files.sort()) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(FIELD)) continue;
    for (const finding of scanFile(path.relative(rootDir, file), text)) findings.push(finding);
  }

  const problems = [];
  const matched = new Map();
  for (const finding of findings) {
    const entry = allow.find((candidate) => candidate.file === finding.file && candidate.fn === finding.fn && candidate.stmt === finding.stmt);
    if (!entry) continue;
    matched.set(entry, (matched.get(entry) || 0) + 1);
    finding.allow = entry;
  }
  for (const entry of allow) {
    const hits = matched.get(entry) || 0;
    if (hits === 0) {
      problems.push(
        `entry for ${entry.file} in ${entry.fn} matches no write. The statement it names has changed, or the write has gone: re-read the site and update the entry. Nothing about this is silent.`
      );
    } else if (hits > 1) {
      problems.push(
        `${hits} writes in ${entry.file} in ${entry.fn} match one entry. An entry covers one statement, so a second write there needs its own argument - and a second write to this column is the defect this check exists to find.`
      );
    }
  }
  return { findings, allow, problems };
}

function report(result, { strict = false, json = false } = {}) {
  const unlisted = result.findings.filter((finding) => !finding.allow);
  const listed = result.findings.filter((finding) => finding.allow);
  if (json) {
    console.log(JSON.stringify({ found: result.findings.length, allowListed: listed.length, unlisted: unlisted.length, problems: result.problems, findings: result.findings }, null, 2));
  } else {
    for (const finding of result.findings) {
      const where = `${finding.file}:${finding.line} in ${finding.fn} (${finding.how})`;
      if (finding.allow) {
        console.log(`  allow-listed  ${where}`);
      } else {
        console.log(`  UNLISTED      ${where}`);
        console.log(`      ${finding.stmt.slice(0, 200)}`);
      }
    }
    for (const problem of result.problems) console.log(`  PROBLEM  ${problem}`);
    console.log(
      `settled-marker writes: ${result.findings.length} found, ${listed.length} allow-listed, ${unlisted.length} unlisted`
    );
  }
  if (result.problems.length) return 1;
  if (strict && unlisted.length) return 1;
  return 0;
}

module.exports = { scan, scanFile, report, ALLOW, FIELD, RULE, WRITE_CALLEES, WRITE_KEYS };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const result = scan();
  process.exit(report(result, { strict: argv.includes("--strict"), json: argv.includes("--json") }));
}
