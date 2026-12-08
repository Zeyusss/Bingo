#!/usr/bin/env node
// Money figures a test derives for itself instead of asking the code.
//
// The defect this finds merged green twice in two days. The one to hold on to is
// tests/unit/case-decision.spec.ts: a local `balance()` summed credits only where
// entryType was "sale_earning" and summed debits for every direction, so the credit
// chargebackWonEntryFor writes - entry type "chargeback_won" from the SELLER_ENTRY
// map at packages/utils/seller-ledger.ts:56, built at :342, written by
// seller-ledger-write.ts:340 - was invisible to the assertion, which read 0.
//
// The arithmetic was not the problem. A plain sum over every row fails loudly when a
// row nobody expected appears; a sum over rows SELECTED by an equality literal on a
// column with a closed set of values ignores it. So the rule is about the selection:
//
//   M1  a money figure is derived by reducing rows that were selected by an
//       equality or inequality on an enumerated column (entryType, direction,
//       status, kind, refundStatus, role, paymentMethod, paymentType, fundsHeldBy),
//       and the figure is asserted against a numeric literal - directly, or through
//       a local helper that the assertion calls.
//
// All three have to hold: a derivation, a selection, a literal assertion. The
// derivation without a selection is the whole-set sum at
// tests/integration/seller-wallet-ledger.spec.ts:834, which is loud. The derivation
// and the selection without a literal assertion is a comparison against the code's
// own output, which is also loud. Only all three are silent, and only the silent
// shape is worth a guard.
//
// Whether a function owns the figure is NOT one of the conditions. Making it one
// would have kept the rule silent on three of the five sites it finds today, and
// those are the ones a reader copies: a one-entry-type total at
// tests/integration/cash-remittance-repair.spec.ts:311 and
// tests/integration/seller-wallet-ledger.spec.ts:387 and :1038, where no function
// owns "the sum of one entry type". The owner is used in the finding text instead,
// so an entry has to say either which function should have answered or which rows
// the selection cannot see.
//
// NOT COVERED, deliberately, rather than left implied:
//  - the `* 100` family: 14 sites under tests/unit and tests/integration, 24 under
//    tests/e2e. All but one are differential references (money-helper.spec.ts:18,
//    platform-fee.spec.ts:27, product-line-totals.spec.ts:24 and :32) or
//    percentages. The exception is create-payment-session.spec.ts:1883, which
//    hand-builds the buyer's charge as Math.round((9.95 * 3 - 2.98) * 100) / 100
//    while sessionTotalFromSubtotal is exported (resolve-cart-pricing.ts:308) and
//    has its own spec (money-line-totals.spec.ts:110). Covering that shape needs
//    thirteen allow-list entries to catch one site, which is the noise profile that
//    gets a guard switched off.
//  - create-payment-session.spec.ts:1943 `piasters()`: Math.round(v * 100) per
//    element, major to integer minor. toPiastres returns major units, so nothing
//    owns that conversion yet; a toMinor export comes first, then the rule.
//  - accumulation outside `reduce` (a `for ... of` with `sum += row.amountMinor`).
//    No site in the tree uses it today, and a rule path with no site is a path
//    nobody has run.
//  - tests/e2e: outside the roots below.
//  - `account` is not in the enumerated list on purpose. Every ledger sum selects
//    one account, walletBalanceOf included, so listing it would flag the calls that
//    are the fix. If a defect ever hides behind an account filter, add the column
//    and argue the existing sites.
//  - the column list is a judgement about which columns are closed sets. A column
//    that becomes a closed set later is a one-line change here.
//
// Allow-list: the discipline of scripts/count-guard-check.js, and it reuses that
// script's `normalise` so a statement key means the same thing in both. An entry is
// {rule, file, fn, stmt, reason, fnHash}. An entry whose function has changed since
// the reason was written is a stale entry and a problem; an entry that matches no
// finding, or two, is a problem and nothing is written; every run prints found,
// argued, known-defect and unlisted per rule; --strict exits 1 on an unlisted
// finding.
//
// One difference from that list, on purpose. Every entry there argues that the
// finding cannot matter. A money entry may instead be a known defect: `knownDefect:
// true` plus `shouldCall`, naming the function that owns the figure. Those are
// counted and printed separately on every run, so a live defect cannot sit
// unnoticed among the argued entries, and editing the derivation makes its entry
// stale, which is the pressure to fix it rather than re-argue it.
//
// Advisory by default: prints what it finds and exits 0. Run from the repo root:
//   node scripts/money-figure-check.js [--strict] [--json] [--write-fn-hashes]

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const ts = require("typescript");
const { normalise } = require("./count-guard-check");

const RULE = "M1";
const DEFAULT_ROOTS = ["tests/unit", "tests/integration"];
const MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toBeCloseTo"]);

// The columns whose values are a closed set, so an equality on one of them is a
// selection that can leave a value out.
const ENUMERATED = new Set([
  "entryType",
  "direction",
  "status",
  "kind",
  "refundStatus",
  "role",
  "paymentMethod",
  "paymentType",
  "fundsHeldBy",
]);

// Used in the finding text, so the reader of a finding is told which function the
// figure belongs to when one exists. Not a condition; see the header.
const FIGURE_OWNERS = [
  [/balance/i, "walletBalanceOf (packages/utils/seller-ledger.ts)"],
  [/subtotal|total/i, "sessionTotalFromSubtotal (resolve-cart-pricing.ts) or sumLineAmounts (money.ts)"],
  [/discount/i, "discountMinorForShop (seller-ledger-write.ts)"],
  [/fee/i, "platformFeeMinorUnits or splitSessionFee (packages/utils/platform-fee.ts)"],
  [/refund/i, "recordRefundedMinor or planRefundAllocation"],
  [/held|reserve/i, "heldMinorForShop or reservedRefundHoldMinorForShop (seller-ledger-write.ts)"],
  [/earning|payout/i, "paidDirectlyToSellerMinor (seller-ledger-write.ts)"],
  [/piastre/i, "toPiastres (money.ts)"],
];

const ALLOW = [
  {
    fnHash: "cb62916088a75198",
    rule: "M1",
    file: "tests/integration/cash-remittance-repair.spec.ts",
    fn: "it(writes the second reversal when a first partial refund is already recorded)",
    stmt: "(await rowsFor(orderId)) .filter((r) => r.entryType === \"sale_reversal\") .reduce((sum, r) => sum + r.amountMinor, 0)",
    reason: "The figure is the total of one row type after the repair, and no function owns the sum of the sale_reversal rows: the row set it cannot see is a reversal written under a different entry type. The same test already asserts the writer's own count (result.reversalRowsWritten) and the one new row's amount, so this sum is a cross-check rather than the only witness.",
  },
  {
    fnHash: "5e47520824e8a300",
    rule: "M1",
    file: "tests/integration/seller-wallet-ledger.spec.ts",
    fn: "it(writes a second reversal for a second, larger refund)",
    stmt: "reversals.reduce((sum, row) => sum + row.amountMinor, 0)",
    reason: "Redundant with the line above it, which asserts the exact row list [9000, 27000]: a reversal written under another entry type would change that list and fail there. The sum adds nothing the row list does not already pin, and the list is the assertion that names the rows.",
  },
  {
    fnHash: "d8ec7263836bb0ed",
    rule: "M1",
    file: "tests/integration/seller-wallet-ledger.spec.ts",
    fn: "it(keeps both debits, so the order's reversals add up to the money that went back)",
    stmt: "reversals.reduce((sum, row) => sum + row.amountMinor, 0)",
    reason: "No function owns the total of the sale_reversal rows for one order, and the assertion above it already names the rows it sums. The reduction restates that list, so a reversal written under a new entry type would be visible in the list assertion and the sum is a restatement rather than the only witness.",
  },
  {
    fnHash: "523832399703924b",
    rule: "M1",
    file: "tests/unit/case-decision.spec.ts",
    fn: "balance",
    stmt: "() => rows.filter((row) => row.direction === \"credit\").reduce((sum, row) => sum + row.amountMinor, 0) - rows.filter((row) => row.direction === \"debit\").reduce((sum, row) => sum + row.amountMinor, 0)",
    knownDefect: true,
    shouldCall: "walletBalanceOf (packages/utils/seller-ledger.ts)",
    reason: "Known defect, not an argued exception. balance() now sums every credit and every debit, so the chargeback_won credit it used to miss is counted, but it still derives the figure itself instead of calling walletBalanceOf (packages/utils/seller-ledger.ts), which splits credits by availableAt and answers a question a flat credits-minus-debits figure cannot. Its selection is now an equality on direction, so a direction nobody thought of is the row it cannot see. This entry keeps the build green until balance() calls it; editing balance() makes the entry stale.",
  },
  {
    fnHash: "eab9074870807c7f",
    rule: "M1",
    file: "tests/unit/sale-order-figures.spec.ts",
    fn: "it(does not count an abandoned or cancelled line as sold)",
    stmt: "counted.reduce((sum, row) => sum + row.quantity, 0)",
    reason: "The test applies the where clause the code built (row.order.status === clause.status) to its own fixture rows to show what that clause selects. The figure is a mirror of the clause rather than a second opinion on it: a status the clause does not name is invisible to both sides, which is a question for fetchShopTopSellingProducts and not for this assertion.",
  },
  {
    fnHash: "eab9074870807c7f",
    rule: "M1",
    file: "tests/unit/sale-order-figures.spec.ts",
    fn: "it(does not count an abandoned or cancelled line as sold)",
    stmt: "counted.reduce((sum, row) => sum + row.quantity * row.price, 0)",
    reason: "The test applies the where clause the code built (row.order.status === clause.status) to its own fixture rows to show what that clause selects. The figure is a mirror of the clause rather than a second opinion on it: a status the clause does not name is invisible to both sides, which is a question for fetchShopTopSellingProducts and not for this assertion.",
  },
];

// ---------------------------------------------------------------------------
// Reading the tree
// ---------------------------------------------------------------------------

function defaultRoots() {
  return DEFAULT_ROOTS.filter((root) => fs.existsSync(root));
}

function collect(rootDir, roots) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "fixtures") continue;
        walk(next);
      } else if (/\.spec\.tsx?$/.test(entry.name)) {
        files.push(next);
      }
    }
  };
  for (const root of roots) walk(path.join(rootDir, root));
  return files.sort();
}

// ---------------------------------------------------------------------------
// The shapes
// ---------------------------------------------------------------------------

const lineOf = (sourceFile, node) =>
  sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

function numericLiteralText(node) {
  if (!node) return null;
  if (ts.isNumericLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return numericLiteralText(node.expression);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = numericLiteralText(node.operand);
    return inner === null ? null : `-${inner}`;
  }
  return null;
}

function propertyNameOf(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return null;
}

function isComparison(node) {
  if (!ts.isBinaryExpression(node)) return false;
  const kind = node.operatorToken.kind;
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken
  );
}

// The first comparison in this subtree that asks an enumerated column for one value.
function selectionIn(node, sourceFile) {
  let hit = null;
  const walk = (current) => {
    if (hit) return;
    if (isComparison(current)) {
      for (const [property, other] of [
        [propertyNameOf(current.left), current.right],
        [propertyNameOf(current.right), current.left],
      ]) {
        if (property && ENUMERATED.has(property)) {
          const literal = ts.isStringLiteralLike(other) ? other.text : null;
          hit = {
            property,
            value: literal !== null ? JSON.stringify(literal) : normalise(other.getText(sourceFile)),
            literal,
          };
          return;
        }
      }
    }
    ts.forEachChild(current, walk);
  };
  walk(node);
  return hit;
}

// A `.filter(...)` call inside this subtree whose callback selects on an enumerated
// column.
function filterIn(node, sourceFile) {
  let hit = null;
  const walk = (current) => {
    if (hit) return;
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      current.expression.name.text === "filter" &&
      current.arguments.length > 0
    ) {
      const selection = selectionIn(current.arguments[0], sourceFile);
      if (selection) {
        hit = { call: current, selection };
        return;
      }
    }
    ts.forEachChild(current, walk);
  };
  walk(node);
  return hit;
}

// The declaration of a local identifier in this file, when it has one. When a name
// is declared more than once (the same helper name in two tests), the nearest
// declaration above the site is the one that binds.
function initializerOf(name, sourceFile, from) {
  const candidates = [];
  const walk = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      candidates.push({ at: node.getStart(sourceFile), initializer: node.initializer });
    }
    ts.forEachChild(node, walk);
  };
  walk(sourceFile);
  if (candidates.length === 0) return null;
  if (!from) return candidates[0].initializer;
  const limit = from.getStart(sourceFile);
  const above = candidates.filter((candidate) => candidate.at < limit);
  if (above.length === 0) return candidates[0].initializer;
  return above.sort((a, b) => b.at - a.at)[0].initializer;
}

// Every `.reduce(...)` in this subtree whose receiver, followed one step through a
// local declaration, was filtered on an enumerated column.
function derivationsIn(node, sourceFile) {
  const out = [];
  const walk = (current) => {
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      current.expression.name.text === "reduce"
    ) {
      const receiver = current.expression.expression;
      const base = ts.isIdentifier(receiver) ? initializerOf(receiver.text, sourceFile, current) || receiver : receiver;
      const filtered = filterIn(base, sourceFile);
      if (filtered) out.push({ reduce: current, selection: filtered.selection, filterCall: filtered.call });
    }
    ts.forEachChild(current, walk);
  };
  walk(node);
  return out;
}

function enclosingFunction(node) {
  let current = node.parent;
  while (current) {
    if (
      ts.isArrowFunction(current) ||
      ts.isFunctionExpression(current) ||
      ts.isFunctionDeclaration(current) ||
      ts.isMethodDeclaration(current)
    ) {
      return current;
    }
    current = current.parent;
  }
  return node;
}

function nameOfFunction(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent)) return propertyNameOf(parent.name) || "<anonymous>";
  return "<anonymous>";
}

// A derivation that lives inside a test callback is named for the test, so the
// allow-list key says which case it is.
function nameOfEnclosingTest(node) {
  let current = node.parent;
  while (current) {
    if (ts.isCallExpression(current) && current.arguments.length > 0 && ts.isStringLiteralLike(current.arguments[0])) {
      const callee = ts.isIdentifier(current.expression)
        ? current.expression.text
        : ts.isPropertyAccessExpression(current.expression)
          ? current.expression.name.text
          : null;
      if (callee === "it" || callee === "test") return `it(${current.arguments[0].text})`;
    }
    current = current.parent;
  }
  return "<anonymous>";
}

function ownerFor(name) {
  for (const [pattern, owner] of FIGURE_OWNERS) if (pattern.test(name)) return owner;
  return null;
}

function hash(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function scanSource(relative, source) {
  const sourceFile = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const byKey = new Map();
  const assertions = [];

  // Every `expect(<subject>).toBe(<number>)` in the file.
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      MATCHERS.has(node.expression.name.text) &&
      node.arguments.length > 0 &&
      numericLiteralText(node.arguments[0]) !== null
    ) {
      const expectCall = node.expression.expression;
      if (
        ts.isCallExpression(expectCall) &&
        ts.isIdentifier(expectCall.expression) &&
        expectCall.expression.text === "expect" &&
        expectCall.arguments.length > 0
      ) {
        assertions.push({ subject: expectCall.arguments[0], at: lineOf(sourceFile, node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  for (const assertion of assertions) {
    // `expect(balance()).toBe(0)` analyses balance()'s body; `expect(rows.filter(...).reduce(...))`
    // analyses the expression itself.
    let subject = assertion.subject;
    let helperName = null;
    if (ts.isCallExpression(subject) && ts.isIdentifier(subject.expression)) {
      const called = subject.expression.text;
      const declared = initializerOf(called, sourceFile, subject);
      if (declared && (ts.isArrowFunction(declared) || ts.isFunctionExpression(declared) || ts.isFunctionDeclaration(declared))) {
        subject = declared;
        helperName = called;
      }
    } else if (ts.isIdentifier(subject)) {
      // `expect(soldUnits).toBe(2)`: the figure was built one line up and named.
      const declared = initializerOf(subject.text, sourceFile, subject);
      if (declared) subject = declared;
    }

    const derivations = derivationsIn(subject, sourceFile);
    if (derivations.length === 0) continue;

    // A named helper is one figure however many reductions build it (a balance is a
    // credit side and a debit side), so it is one finding keyed on the helper. An
    // inline derivation is keyed on the expression that derives it, because two
    // sums in one test are two figures.
    const first = derivations[0];
    const enclosing = enclosingFunction(first.reduce);
    const declaredName = nameOfFunction(enclosing);
    const fn = helperName || (declaredName !== "<anonymous>" ? declaredName : nameOfEnclosingTest(first.reduce));
    const statement = helperName ? normalise(subject.getText(sourceFile)) : normalise(first.reduce.getText(sourceFile));
    const key = `${relative}|${fn}|${statement}`;

    let finding = byKey.get(key);
    if (!finding) {
      finding = {
        rule: RULE,
        file: relative,
        fn,
        statement,
        line: lineOf(sourceFile, first.filterCall),
        assertedAt: [],
        selections: [],
        fnHash: hash(normalise(enclosing.getText(sourceFile))),
        fnSpan: `${relative}:${lineOf(sourceFile, enclosing)}-${sourceFile.getLineAndCharacterOfPosition(enclosing.getEnd()).line + 1}`,
        owner: ownerFor(fn),
      };
      byKey.set(key, finding);
    }
    if (!finding.assertedAt.includes(assertion.at)) finding.assertedAt.push(assertion.at);
    for (const derivation of derivations) {
      const seen = finding.selections.some(
        (selection) => selection.property === derivation.selection.property && selection.value === derivation.selection.value
      );
      if (!seen) finding.selections.push(derivation.selection);
    }
  }

  return [...byKey.values()];
}

// ---------------------------------------------------------------------------
// The allow-list, held the way count-guard-check.js holds its own
// ---------------------------------------------------------------------------

function scan({ rootDir = process.cwd(), roots = defaultRoots(), allow = ALLOW } = {}) {
  const findings = [];
  for (const file of collect(rootDir, roots)) {
    const relative = path.relative(rootDir, file).split(path.sep).join("/");
    findings.push(...scanSource(relative, fs.readFileSync(file, "utf8")));
  }
  findings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));

  const problems = [];
  const used = new Map();
  for (const finding of findings) {
    const matches = allow.filter(
      (entry) => entry.rule === finding.rule && entry.file === finding.file && entry.fn === finding.fn && entry.stmt === finding.statement
    );
    if (matches.length > 1) problems.push(`two entries cover ${finding.file}:${finding.line} in ${finding.fn}`);
    finding.allow = matches[0] || null;
    if (finding.allow) used.set(finding.allow, (used.get(finding.allow) || 0) + 1);
    if (finding.allow && finding.allow.fnHash && finding.allow.fnHash !== finding.fnHash) {
      problems.push(
        `stale entry: ${finding.file} in ${finding.fn} - the derivation changed since this reason was written. Read the reason again (${finding.fnSpan}), then regenerate with --write-fn-hashes`
      );
    }
  }

  const ownList = allow === ALLOW;
  for (const entry of allow) {
    if (!used.get(entry)) {
      problems.push(
        `dead entry: ${entry.file} in ${entry.fn} - it matched no finding. Either the site changed or it was fixed, and an entry nobody re-reads is how a list rots.`
      );
      continue;
    }
    if (ownList && !entry.fnHash) problems.push(`entry without a function hash: ${entry.file} in ${entry.fn} - regenerate with --write-fn-hashes`);
    if (entry.knownDefect && !entry.shouldCall) problems.push(`known-defect entry without shouldCall: ${entry.file} in ${entry.fn}`);
    if (!entry.knownDefect && !holdsAMoneyBar(entry.reason)) {
      problems.push(`reason too thin: ${entry.file} in ${entry.fn} - say which function owns the figure or which rows the selection cannot see`);
    }
  }

  const counts = {
    found: findings.length,
    argued: findings.filter((finding) => finding.allow && !finding.allow.knownDefect).length,
    knownDefect: findings.filter((finding) => finding.allow && finding.allow.knownDefect).length,
    unlisted: findings.filter((finding) => !finding.allow).length,
    byRule: { [RULE]: findings.length },
  };
  return { findings, allow, problems, counts };
}

// A money reason has to say what the selection can and cannot see, or which
// function should have answered. That is a different bar from the count guard's,
// whose entries argue the finding cannot matter: here the honest answer for some
// sites is that it does matter and no function owns the figure yet.
const MONEY_BAR =
  /owns|cannot see|invisible|no function|nobody owns|one entry type|one row type|redundant|already asserted|mirror of the clause/i;

function holdsAMoneyBar(reason) {
  const text = String(reason || "");
  return text.length >= 120 && MONEY_BAR.test(text);
}

function report(result, { strict = false, json = false } = {}) {
  if (json) {
    console.log(
      JSON.stringify(
        {
          counts: result.counts,
          findings: result.findings.map((finding) => ({
            rule: finding.rule,
            file: finding.file,
            line: finding.line,
            fn: finding.fn,
            property: finding.selections.map((selection) => selection.property),
            value: finding.selections.map((selection) => selection.value),
            assertedAt: finding.assertedAt,
            owner: finding.owner,
            knownDefect: Boolean(finding.allow && finding.allow.knownDefect),
            allow: finding.allow ? { fn: finding.allow.fn, knownDefect: Boolean(finding.allow.knownDefect) } : null,
          })),
          problems: result.problems,
        },
        null,
        2
      )
    );
    return result.problems.length > 0 || (strict && result.counts.unlisted > 0) ? 1 : 0;
  }

  for (const finding of result.findings) {
    const state = !finding.allow ? "unlisted" : finding.allow.knownDefect ? "known defect" : "argued";
    const at = finding.assertedAt.length === 1 ? `:${finding.assertedAt[0]}` : `:${finding.assertedAt[0]} and ${finding.assertedAt.length - 1} more`;
    console.log(`${finding.file}:${finding.line}  ${finding.fn}()  ${finding.rule}  ${state}`);
    const selects = finding.selections.map((selection) => `${selection.property} === ${selection.value}`).join(" and ");
    console.log(`    selects rows by ${selects}, reduces them, and asserts the figure against a literal at ${at}`);
    console.log(
      finding.owner
        ? `    ${finding.owner} owns this figure; this derivation does not call it`
        : "    no function owns this figure: the rows this selection cannot see are the ones a new value of the column would add"
    );
    if (finding.allow && finding.allow.knownDefect) console.log(`    known defect: should call ${finding.allow.shouldCall}`);
  }

  const { found, argued, knownDefect, unlisted } = result.counts;
  console.log(`\nmoney figures: ${found} found, ${argued} argued, ${knownDefect} known defect, ${unlisted} unlisted`);
  for (const problem of result.problems) console.log(`problem: ${problem}`);
  if (result.problems.length > 0) console.log("the allow-list is broken: this exits 1 whether or not --strict is on");
  return result.problems.length > 0 || (strict && unlisted > 0) ? 1 : 0;
}

function writeFnHashes({ file = __filename } = {}) {
  const result = scan();
  const wanted = new Map();
  for (const finding of result.findings) if (finding.allow) wanted.set(finding.allow, finding.fnHash);
  const unmatched = result.allow.filter((entry) => !wanted.has(entry));
  if (unmatched.length > 0) {
    throw new Error(
      `the scan matched ${result.allow.length - unmatched.length} of ${result.allow.length} entries: ${unmatched.length} matched no finding, so their hashes would have been left as they are. The first is ${unmatched[0].file} in ${unmatched[0].fn}. Nothing was written.`
    );
  }
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("const ALLOW = ["));
  if (start < 0) throw new Error("the allow-list is not in this file any more");
  let i = start + 1;
  let entry = 0;
  const written = [];
  while (i < lines.length && entry < result.allow.length) {
    if (lines[i] !== "  {") {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end] !== "  },") end++;
    const target = result.allow[entry];
    const hashValue = wanted.get(target);
    const fileLine = lines.slice(i, end).find((line) => line.startsWith("    file: "));
    const fnLine = lines.slice(i, end).find((line) => line.startsWith("    fn: "));
    const quoted = (line, key) => JSON.parse(line.trim().slice(key.length).replace(/,$/, ""));
    const blockFile = fileLine ? quoted(fileLine, "file: ") : null;
    const blockFn = fnLine ? quoted(fnLine, "fn: ") : null;
    if (blockFile !== target.file || blockFn !== target.fn) {
      throw new Error(
        `the writer is out of step at entry ${entry + 1}: the file has ${blockFile} in ${blockFn}, the list has ${target.file} in ${target.fn}. Nothing was written.`
      );
    }
    if (hashValue) {
      const at = lines.findIndex((line, k) => k > i && k < end && line.startsWith("    fnHash: "));
      const next = `    fnHash: "${hashValue}",`;
      if (at >= 0) {
        if (lines[at] !== next) {
          lines[at] = next;
          written.push([target, "changed"]);
        }
      } else {
        lines.splice(i + 1, 0, next);
        written.push([target, "added"]);
      }
    }
    entry++;
    i = end + 1;
  }
  if (entry !== result.allow.length) throw new Error(`wrote ${entry} of ${result.allow.length} entries. Nothing was written.`);
  fs.writeFileSync(file, lines.join("\n"));
  return written;
}

module.exports = {
  scan,
  scanSource,
  report,
  writeFnHashes,
  holdsAMoneyBar,
  defaultRoots,
  collect,
  ALLOW,
  ENUMERATED,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes("--write-fn-hashes")) {
    const written = writeFnHashes();
    console.log(`fn hashes: ${written.length} written`);
    for (const [entry, how] of written) console.log(`  ${how}: ${entry.file} in ${entry.fn}`);
    process.exit(0);
  }
  const result = scan();
  process.exit(report(result, { strict: argv.includes("--strict"), json: argv.includes("--json") }));
}
