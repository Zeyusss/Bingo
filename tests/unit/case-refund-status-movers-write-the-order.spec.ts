// Every write that moves `order_cases.refundStatus` must write the order in the same
// transaction, and until this file nothing enforced that.
//
// The invariant is load-bearing and it was only ever a convention. `case-refund-reinstated.ts`
// says so in its own comment: what makes its read inside the transaction safe "is a property of
// the other writers - every mover of order_cases.refundStatus writes the orders document under a
// guard in the same transaction - and a future writer that moves the case without touching the
// order would reopen the window with nothing to catch it". A case reading "settled" beside an
// order still asking for that refund is money the queue keeps asking a person to send and no
// route can close: settle refuses a case that is no longer `manual_pending`, and reopen refuses
// once money has settled.
//
// So this scans the sources with TypeScript, the way tests/unit/refunded-minor-lowering-writes
// does for row 2059, and asks one question per site: does the `data` of this case write set
// `refundStatus`, and if it does, does the transaction that contains it also write the order -
// on a path that actually runs, not merely somewhere in the same callback?
//
// What counts as a mover. The `data` of an `order_cases.update / updateMany / upsert` call,
// whether written inline, as a name, as the shorthand `{ where, data }`, or assembled with
// spreads - a name is resolved through its declaration in an enclosing block, and a spread
// through its own initializer. A `data` that cannot be read that way is reported rather than
// skipped, because a scan that drops what it cannot parse reports coverage it does not have.
//
// What counts as paired, and the three shapes that are not. The order write must be in the same
// statement list as the mover, in a statement that always runs, with no return, throw, continue
// or break between the two; or, when the mover is inside an `if` branch, anywhere in that same
// branch. Three shapes that a looser rule passed and this one does not:
//   - a mover beside a sibling `if` that writes the order. The `if` may not run, so it is not a
//     pairing. ("Release the reservation when there is one, otherwise just move the case" is
//     exactly this shape.)
//   - an order write before a `return` that the mover's path never reaches.
//   - an order write in the other branch of the same transaction.
// A mover inside a call to a repo helper that opens the transaction itself - withRefundedMinor's
// `precondition` and `write` callbacks - is paired when the helper's own body opens a
// `$transaction` and an order write sits anywhere in that call's arguments. That is the only
// fallback, and it is not offered to an inline `$transaction`, where a sibling branch is a path
// that may not run.
//
// Identity, and why it is not a line number. A site is named by its file, its enclosing function
// (or the property a callback is assigned to), its ordinal among the movers in that function, and
// the value it writes - "case-decision.ts :: decideCase #2 (failed)". Prose edits move line
// numbers, and an allowance that has to be refreshed after a comment grows trains a reviewer to
// re-approve something that has nothing to do with the invariant. An unnamed container or a
// duplicate identity fails the scan instead of being guessed at.
//
// Two sites write `refundStatus` and deliberately do not write the order. Each carries a sentence
// saying what the order reads at that point, and, where the sentence says the branch is dominated
// by a guard, the guard itself. The dominance check is lexical: the named guard has to be the
// condition of an `if` that encloses the mover, so a guard on some other field, or one from a
// different branch of the same transaction, does not satisfy it.
//
// KNOWN BLIND SPOTS, said here rather than discovered later. This scan cannot see:
//   - a `data` produced by a call, such as `data: buildPayload(...)`. It is reported as
//     unreadable and fails rather than passing.
//   - an `upsert`'s nested `create:` and `update:` payloads. Only `data` is read.
//   - a transaction opened by a helper imported from outside this repo, or through an injected
//     `deps.prisma`: the mover then looks unpaired and fails, which is the safe direction.
//   - a write through a raw command, an aggregation with `$set`, or a dynamic property such as
//     `db["order_cases"]`. The scan keys on the property name and the four Prisma write methods.
//   - reachability that is not lexical: a pairing inside a `try` whose `catch` returns, or a
//     guard clause written as `if (!ok) return` before the mover, is not analysed as dominance.
//     Those shapes fail closed - the site needs an argued exception - rather than passing.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

const ROOT = join(__dirname, "..", "..");
const CASE_WRITE_METHODS = new Set(["update", "updateMany", "upsert"]);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    if (["node_modules", ".git", "dist", "coverage", ".next"].includes(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.(spec|test)\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
};

const SOURCES = ["apps", "packages"].flatMap((dir) => walk(join(ROOT, dir)));

const parsed = SOURCES.map((file) => {
  const text = readFileSync(file, "utf8");
  return { file, text, source: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true) };
});

/** Every function in the tree by name, so a call to a helper can be followed to the file that
 *  declares it. Only the body text is kept: the question is whether it opens a transaction. */
const helperBodies = (): Map<string, string> => {
  const bodies = new Map<string, string>();
  for (const { source } of parsed) {
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        bodies.set(node.name.text, node.initializer.getText(source));
      }
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        bodies.set(node.name.text, node.body.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return bodies;
};
const HELPER_BODIES = helperBodies();

const normalise = (text: string) => text.replace(/\s+/g, " ").trim();

const objectOf = (expr: ts.Expression | undefined, at: ts.Node): ts.ObjectLiteralExpression | null => {
  if (!expr) return null;
  let node: ts.Expression = expr;
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    node = node.expression;
  }
  if (ts.isObjectLiteralExpression(node)) return node;
  if (!ts.isIdentifier(node)) return null;
  const name = node.text;
  for (let scope: ts.Node | undefined = at; scope; scope = scope.parent) {
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
            return objectOf(declaration.initializer, declaration);
          }
        }
      }
    }
  }
  return null;
};

const propertyValue = (object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && property.name.getText() === name) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
  }
  return undefined;
};

const writesRefundStatus = (
  object: ts.ObjectLiteralExpression,
  at: ts.Node,
): { mover: boolean; unknown: string[] } => {
  let mover = false;
  const unknown: string[] = [];
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && property.name.getText() === "refundStatus") mover = true;
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === "refundStatus") mover = true;
    if (ts.isSpreadAssignment(property)) {
      const inner = objectOf(property.expression, at);
      if (!inner) {
        unknown.push(property.expression.getText());
        continue;
      }
      const nested = writesRefundStatus(inner, at);
      if (nested.mover) mover = true;
      unknown.push(...nested.unknown);
    }
  }
  return { mover, unknown };
};

const isCaseWrite = (call: ts.CallExpression): boolean => {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (!CASE_WRITE_METHODS.has(callee.name.text)) return false;
  return ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === "order_cases";
};

const isOrderWrite = (call: ts.CallExpression): boolean => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text === "recordRefundOnOrder";
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (!["update", "updateMany", "upsert"].includes(callee.name.text)) return false;
  return ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === "orders";
};

const transactionScopeOf = (at: ts.Node): ts.CallExpression | null => {
  for (let node: ts.Node | undefined = at; node; node = node.parent) {
    if (!ts.isCallExpression(node)) continue;
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "$transaction") return node;
    if (ts.isIdentifier(callee)) {
      const body = HELPER_BODIES.get(callee.text);
      if (body && body.includes("$transaction")) return node;
    }
  }
  return null;
};

const statementListOf = (node: ts.Node): { statements: ts.NodeArray<ts.Node>; index: number } | null => {
  let current: ts.Node = node;
  while (current.parent && !ts.isBlock(current.parent) && !ts.isSourceFile(current.parent)) {
    current = current.parent;
  }
  const owner = current.parent;
  if (!owner || (!ts.isBlock(owner) && !ts.isSourceFile(owner))) return null;
  const statements = owner.statements as ts.NodeArray<ts.Node>;
  const index = statements.indexOf(current as ts.Statement);
  return index < 0 ? null : { statements, index };
};

const alwaysRuns = (statement: ts.Node): boolean =>
  !ts.isIfStatement(statement) &&
  !ts.isTryStatement(statement) &&
  !ts.isForStatement(statement) &&
  !ts.isForOfStatement(statement) &&
  !ts.isForInStatement(statement) &&
  !ts.isWhileStatement(statement) &&
  !ts.isDoStatement(statement) &&
  !ts.isSwitchStatement(statement);

const hasEarlyExit = (statement: ts.Node): boolean => {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (
      ts.isReturnStatement(node) ||
      ts.isThrowStatement(node) ||
      ts.isContinueStatement(node) ||
      ts.isBreakStatement(node)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return found;
};

const containsOrderWrite = (scope: ts.Node): boolean => {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(node) && isOrderWrite(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return found;
};

const pairedOrderWrite = (mover: ts.Node, scope: ts.CallExpression): boolean => {
  const list = statementListOf(mover);
  if (list) {
    for (let index = 0; index < list.statements.length; index++) {
      if (index === list.index) continue;
      const statement = list.statements[index];
      if (!alwaysRuns(statement)) continue;
      if (!containsOrderWrite(statement)) continue;
      const from = Math.min(index, list.index);
      const to = Math.max(index, list.index);
      if (!list.statements.slice(from, to).some(hasEarlyExit)) return true;
    }
    if (containsOrderWrite(list.statements[list.index])) return true;
  }
  // Inside an if branch: that branch is the container, and a write in it has to clear the same
  // no-jump rule. Walking further out would let a sibling branch answer for this one.
  for (let node: ts.Node | undefined = mover; node && node !== scope; node = node.parent) {
    const parent: ts.Node | undefined = node.parent;
    if (parent && ts.isIfStatement(parent) && (parent.thenStatement === node || parent.elseStatement === node)) {
      return containsOrderWrite(node);
    }
  }
  // A repo helper that opens the transaction and receives this mover as a callback.
  if (ts.isIdentifier(scope.expression)) {
    const body = HELPER_BODIES.get(scope.expression.text);
    if (body && body.includes("$transaction") && containsOrderWrite(scope)) return true;
  }
  return false;
};

/** The nearest named container: a function declaration, the `const` a function is assigned to, or
 *  the property a callback is passed as. */
const containerNameOf = (node: ts.Node): string | null => {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      const initializer = current.initializer;
      if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
        return current.name.text;
      }
    }
    if (ts.isPropertyAssignment(current)) {
      const initializer = current.initializer;
      if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
        return normalise(current.name.getText());
      }
    }
    if (ts.isMethodDeclaration(current) && current.name) return normalise(current.name.getText());
  }
  return null;
};

/** The conditions of the `if`s whose then-branch encloses this node, nearest first. This is the
 *  lexical relationship a dominance claim has to name: a guard that encloses the mover, not a
 *  line that happens to appear earlier in the transaction. */
const enclosingGuards = (node: ts.Node): string[] => {
  const guards: string[] = [];
  let child: ts.Node = node;
  for (let current: ts.Node | undefined = node.parent; current; child = current, current = current.parent) {
    if (ts.isIfStatement(current) && current.thenStatement === child) {
      guards.push(normalise(current.expression.getText()));
    }
  }
  return guards;
};

type Site = {
  file: string;
  line: number;
  container: string | null;
  ordinal: number;
  signature: string;
  inTransaction: boolean;
  orderWrite: boolean;
  unknownSpreads: string[];
  guards: string[];
  node: ts.Node;
};

const scan = (): Site[] => {
  const sites: Site[] = [];
  for (const { file, source } of parsed) {
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && isCaseWrite(node)) {
        const args = objectOf(node.arguments[0], node);
        const dataObject = objectOf(args ? propertyValue(args, "data") : undefined, node);
        if (dataObject) {
          const { mover, unknown } = writesRefundStatus(dataObject, node);
          if (mover) {
            const scope = transactionScopeOf(node);
            const value = propertyValue(dataObject, "refundStatus");
            sites.push({
              file: relative(ROOT, file),
              line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
              container: containerNameOf(node),
              ordinal: 0,
              signature: value ? normalise(value.getText(source)).slice(0, 40) : "refundStatus",
              inTransaction: Boolean(scope),
              orderWrite: scope ? pairedOrderWrite(node, scope) : false,
              unknownSpreads: unknown,
              guards: enclosingGuards(node),
              node,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  // The ordinal is per container, in source order, so a site keeps its name when prose above it
  // grows or shrinks.
  const counters = new Map<string, number>();
  for (const site of sites) {
    const key = `${site.file}::${site.container}`;
    const next = (counters.get(key) ?? 0) + 1;
    counters.set(key, next);
    site.ordinal = next;
  }
  return sites.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
};

const SITES = scan();

const identityOf = (site: { file: string; container: string | null; ordinal: number; signature: string }) =>
  `${site.file} :: ${site.container} #${site.ordinal} (${site.signature})`;

/** The source text of the named container in a file. A pin is checked against the code itself, not
 *  against the entry's memory of what the code does. */
const containerSourceOf = (file: string, container: string): string => {
  const parsedFile = parsed.find((entry) => relative(ROOT, entry.file) === file);
  if (!parsedFile) throw new Error(`no parsed source for ${file}`);
  let found: string | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    const name =
      ts.isFunctionDeclaration(node) && node.name
        ? node.name.text
        : ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.initializer &&
            (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
          ? node.name.text
          : null;
    if (name === container) {
      found = node.getText(parsedFile.source);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(parsedFile.source);
  if (!found) throw new Error(`${container} is not a function in ${file}`);
  return found;
};

// The two movers that write no order, each with the sentence that makes it safe and, where the
// sentence says a guard dominates the branch, that guard. The rule the money reviewer set: an
// entry is an AND about what the order reads at that point - the state that dominates the branch -
// and never an OR over the ways the branch can be entered. An OR reason admits a state nobody
// checked, and a state nobody checked is what the entry exists to rule out.
const ALLOWED_WITHOUT_ORDER_WRITE: Array<{
  file: string;
  container: string;
  ordinal: number;
  signature: string;
  /** The guarding condition, verbatim, that must lexically enclose the mover. */
  dominatedBy?: string;
  /** The paths this entry pins, each with the order write that pairs with it there. Every condition
   *  is checked against the container's own source, so a gate that changes reds the entry instead of
   *  leaving it arguing a path the code no longer takes. */
  pins?: Array<{ condition: string; orderWrite: string }>;
  reason: string;
}> = [
  {
    file: "apps/order-service/src/utils/case-decision.ts",
    container: "settleManualRefund",
    ordinal: 2,
    signature: '"manual_settled"',
    // Widened with the provider-paid close: the arm now answers either an order that already reads
    // refunded or a provider answer that says the money is already back, and both reach the same
    // no-payout close.
    dominatedBy: 'fresh?.refundStatus === "refunded" || providerSettledIds',
    reason:
      "Already-settled close only: this branch is dominated by fresh?.refundStatus === \"refunded\" or by a provider answer that says the money is already back, both read inside this same transaction (case-decision.ts:585-595,777), so the case update at :835 records manual_settled and its event without moving money or requiring an additional order-status write. The order-scoped platform COD debit at :793-803 selects the explanation after the gate; it is neither an alternate way in nor proof of which case or generation was paid. A real hand settle does atomically write its own COD debit plus refunded on the order (:997-1014,1069-1113), but that historical writer is not what makes this exception safe.",
  },
  {
    file: "apps/order-service/src/controllers/order/cases.ts",
    container: "reopenCase",
    ordinal: 1,
    signature: "null",
    reason:
      "The reopen's order clear is guarded on the order still holding manual_pending, and the same transaction throws CASE_ORDER_MOVED when that clear matches nothing and the order carries any other status, so every committing path either cleared the order or found nothing on it to clear. The case write and the clear are one transaction (cases.ts:1694, :1766-1799); the conditional is the order having a refund to clear, not a second way in.",
  },
  {
    file: "apps/order-service/src/utils/case-decision.ts",
    container: "decideCase",
    ordinal: 2,
    signature: "refundStatus",
    pins: [
      {
        condition: "check.refunds && !lostChargeback",
        orderWrite:
          "recordRefundedMinor increments the order's refundedMinor before the case write, and the order clear writes refundStatus after it, both in this transaction",
      },
      {
        condition: "lostChargeback",
        orderWrite:
          "none of its own: the provider call and the recordRefundedMinor gate are both skipped, so the order clear writes no refundStatus and the case records manual_settled",
      },
      {
        condition: "moved?.count !== 1",
        orderWrite:
          "the throw between the case write and the order clear rolls the whole transaction back, so a case row that moved writes neither",
      },
      {
        condition: "released?.count !== 1",
        orderWrite:
          "a clear that matches no row only warns: the order moved to another case, and the case row stays this decision's own",
      },
    ],
    reason:
      "The decision write records the refund state the decision reached, and which order write pairs with it depends on the path, so this entry pins each path instead of claiming one shape. A provider refund is gated on `check.refunds && !lostChargeback`: it increments the order's refundedMinor through recordRefundedMinor earlier in this same transaction, and the case write is reached only when that call answered ok, because a cap refusal returns out of the transaction and rolls the increment back. A hand refund takes the same call with moneyMoved false - the amount is recorded as a reservation - and the clear then writes refundStatus and refundOwedMinor. A decision on an order with a recorded bank loss takes neither: lostChargeback skips the provider call and the recordRefundedMinor gate, so the case records manual_settled while the clear writes no refundStatus at all, and that order's loss is carried by the loss its own record holds. A decision that refunds nothing writes no refund state on the order because nothing is reserved. The clear itself is conditional on the order still carrying this case's mark: when it matches zero rows the transaction only warns that the order moved to another case, and the case row it wrote is still this decision's own.",
  },
  {
    file: "apps/order-service/src/utils/case-decision.ts",
    container: "decideCase",
    ordinal: 1,
    signature: "recordedStatus",
    reason:
      "The provider-failure record. There is no order write on this exception and none is claimed: an answered no-refund or a call that threw moved no money as far as this decision knows, the decision's reservation is written only in the final transaction after a provider answer, and a refunding decision is refused on an order already holding a refund state. What the transaction guarantees is the case status and its event together, not an order field.",
  },
];

describe("the case writes that move refundStatus", () => {
  it("names every mover by function and ordinal, and refuses a site it cannot name", () => {
    // An unnamed container or a duplicate identity is a site the scan cannot report precisely,
    // so it fails rather than being folded into a neighbour.
    const unnamed = SITES.filter((site) => site.container === null).map((site) => `${site.file}:${site.line}`);
    expect(unnamed).toEqual([]);
    const identities = SITES.map(identityOf);
    expect(new Set(identities).size).toBe(identities.length);
  });

  it("finds the movers it knows about, and only those", () => {
    // The inventory. A new mover has to be added here, which is the moment someone is asked
    // whether it writes the order. Named by function and ordinal, so a comment growing above a
    // site does not red this.
    expect(SITES.map(identityOf)).toEqual([
      "apps/order-service/src/controllers/order/cases.ts :: reopenCase #1 (null)",
      'apps/order-service/src/utils/case-decision.ts :: settleManualRefund #1 ("manual_settled")',
      'apps/order-service/src/utils/case-decision.ts :: settleManualRefund #2 ("manual_settled")',
      'apps/order-service/src/utils/case-decision.ts :: settleManualRefund #3 ("manual_settled")',
      "apps/order-service/src/utils/case-decision.ts :: decideCase #1 (recordedStatus)",
      "apps/order-service/src/utils/case-decision.ts :: decideCase #2 (refundStatus)",
      // The claim moved from the writer's precondition into its write callback, so that a cap the
      // writer refuses cannot commit the case move beside it. Same file, same value, same
      // transaction; the identity names the callback the write now sits in.
      'apps/order-service/src/utils/case-refund-reinstated.ts :: write #1 ("manual_pending")',
    ]);
  });

  it("pairs every mover with an order write on a path that runs, or says why it does not", () => {
    const unexplained = SITES.filter(
      (site) =>
        !(site.inTransaction && site.orderWrite) &&
        !ALLOWED_WITHOUT_ORDER_WRITE.some((entry) => identityOf(entry) === identityOf(site)),
    ).map(
      (site) =>
        `${identityOf(site)} at ${site.file}:${site.line} with ` +
        `${site.inTransaction ? "a transaction that does not write the order on its path" : "no transaction at all"}`,
    );

    expect(unexplained).toEqual([]);
  });

  it("makes every exception carry a sentence, and refuses one nobody argued for", () => {
    for (const entry of ALLOWED_WITHOUT_ORDER_WRITE) {
      // Twelve words is not a style rule: it is the smallest thing that cannot be written
      // without saying what makes the site safe.
      expect({ site: identityOf(entry), words: entry.reason.trim().split(/\s+/).length }).toEqual({
        site: identityOf(entry),
        words: expect.any(Number),
      });
      expect(entry.reason.trim().split(/\s+/).length).toBeGreaterThanOrEqual(12);
      expect(entry.reason).not.toMatch(/TODO|FIXME|temporarily|for now/i);
    }
  });

  it("fails an exception that no longer matches a live mover", () => {
    const stale = ALLOWED_WITHOUT_ORDER_WRITE.filter(
      (entry) => !SITES.some((site) => identityOf(site) === identityOf(entry)),
    ).map(identityOf);

    // A stale entry is an exemption nobody is using, and the next mover to drift onto its name
    // would inherit it. Removing it is the fix, not adding a second one.
    expect(stale).toEqual([]);
  });

  it("checks that a dominance claim names a guard that encloses the mover", () => {
    // Lexical, not a string that appears earlier in the transaction: the named condition has to
    // be the condition of an `if` whose then-branch the mover sits in. A guard on another field,
    // or one from a sibling branch, does not satisfy this - which was measured, by swapping this
    // entry's claim for a line from the select above it.
    const claims = ALLOWED_WITHOUT_ORDER_WRITE.filter((entry) => entry.dominatedBy);
    expect(claims.length).toBeGreaterThan(0);
    for (const entry of claims) {
      const site = SITES.find((candidate) => identityOf(candidate) === identityOf(entry));
      expect({ site: identityOf(entry), guards: site?.guards ?? [] }).toEqual({
        site: identityOf(entry),
        guards: expect.arrayContaining([normalise(entry.dominatedBy!)]),
      });
    }
  });

  it("checks every pinned path against the container's own source", () => {
    // The decideCase entry argued one path while the code took another: it named the reservation as
    // the pairing, and a refunding decision on an order with a recorded bank loss never reaches that
    // reservation at all. A pin is not prose - each condition has to appear in the function the entry
    // names, so deleting the lostChargeback skip or rewording the guard reds here instead of leaving
    // an exemption nobody re-read.
    const pinned = ALLOWED_WITHOUT_ORDER_WRITE.filter((entry) => entry.pins?.length);
    expect(pinned.map(identityOf)).toEqual([
      "apps/order-service/src/utils/case-decision.ts :: decideCase #2 (refundStatus)",
    ]);
    for (const entry of pinned) {
      const text = normalise(containerSourceOf(entry.file, entry.container));
      for (const pin of entry.pins!) {
        expect({ condition: pin.condition, found: text.includes(normalise(pin.condition)) }).toEqual({
          condition: pin.condition,
          found: true,
        });
        // A pin that names no order write says nothing about the pairing, which is the whole point
        // of the entry it sits on.
        expect(pin.orderWrite.trim().split(/\s+/).length).toBeGreaterThanOrEqual(6);
      }
    }
  });

  it("names every spread it could not read, rather than passing it", () => {
    // No mover's data object holds a spread the scan cannot read, which is why the inventory can
    // be trusted: the resolver followed every one of them. The spreads in this tree sit in a
    // `where`, where they cannot make a write a mover. The first one to appear in a `data` object
    // lands here and fails.
    const withSpreads = SITES.filter((site) => site.unknownSpreads.length > 0).map(identityOf);
    expect(withSpreads).toEqual([]);
  });
});

describe("what the scan can see", () => {
  // A parser that quietly stops resolving would leave every assertion above green while checking
  // nothing, so it gets fixtures: the same questions, asked of sources in memory.
  const fromSource = (text: string) => {
    const source = ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true);
    const found: Array<{ mover: boolean; inTransaction: boolean; orderWrite: boolean }> = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && isCaseWrite(node)) {
        const args = objectOf(node.arguments[0], node);
        const dataObject = objectOf(args ? propertyValue(args, "data") : undefined, node);
        if (dataObject) {
          const { mover } = writesRefundStatus(dataObject, node);
          const scope = transactionScopeOf(node);
          found.push({
            mover,
            inTransaction: Boolean(scope),
            orderWrite: scope ? pairedOrderWrite(node, scope) : false,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  };

  it("resolves a data object written inline, as a name, and as the shorthand", () => {
    expect(fromSource(`async function f(tx) { await tx.order_cases.update({ where: {}, data: { refundStatus: "failed" } }); }`))
      .toEqual([{ mover: true, inTransaction: false, orderWrite: false }]);
    expect(fromSource(`async function f(tx) { const payload = { refundStatus: "failed" }; await tx.order_cases.update({ where: {}, data: payload }); }`))
      .toEqual([{ mover: true, inTransaction: false, orderWrite: false }]);
    expect(fromSource(`async function f(tx) { const data = { refundStatus: "failed" }; await tx.order_cases.updateMany({ where: {}, data }); }`))
      .toEqual([{ mover: true, inTransaction: false, orderWrite: false }]);
  });

  it("resolves a spread, and reports the one it cannot", () => {
    expect(fromSource(`async function f(tx) { const extra = { refundStatus: "failed" }; await tx.order_cases.update({ where: {}, data: { ...extra } }); }`))
      .toEqual([{ mover: true, inTransaction: false, orderWrite: false }]);
    const unreadable = ts.createSourceFile(
      "fixture.ts",
      `async function f(tx, other) { await tx.order_cases.update({ where: {}, data: { ...other } }); }`,
      ts.ScriptTarget.Latest,
      true,
    );
    let spreads: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && isCaseWrite(node)) {
        const args = objectOf(node.arguments[0], node);
        const dataObject = objectOf(args ? propertyValue(args, "data") : undefined, node);
        if (dataObject) spreads = writesRefundStatus(dataObject, node).unknown;
      }
      ts.forEachChild(node, visit);
    };
    visit(unreadable);
    expect(spreads).toEqual(["other"]);
  });

  it("reads the order write inside the same transaction, and refuses one outside it", () => {
    expect(
      fromSource(`async function f() { return prisma.$transaction(async (tx) => { await tx.order_cases.update({ where: {}, data: { refundStatus: "manual_settled" } }); await tx.orders.updateMany({ where: {}, data: { refundStatus: null } }); }); }`),
    ).toEqual([{ mover: true, inTransaction: true, orderWrite: true }]);
    expect(
      fromSource(`async function f() { await prisma.$transaction(async (tx) => { await tx.order_cases.update({ where: {}, data: { refundStatus: "failed" } }); }); }`),
    ).toEqual([{ mover: true, inTransaction: true, orderWrite: false }]);
  });

  it("refuses an order write in a sibling branch, and one an early return skips", () => {
    // The two shapes the reviewer found, both of which a looser rule read as paired.
    expect(
      fromSource(`async function f() { return prisma.$transaction(async (tx) => { if (reserved) { await tx.orders.updateMany({ where: {}, data: { refundedMinor: 0 } }); } await tx.order_cases.update({ where: {}, data: { refundStatus: "manual_settled" } }); }); }`),
    ).toEqual([{ mover: true, inTransaction: true, orderWrite: false }]);
    expect(
      fromSource(`async function f() { return prisma.$transaction(async (tx) => { await tx.orders.updateMany({ where: {}, data: { refundedMinor: 0 } }); if (nothing) return; await tx.order_cases.update({ where: {}, data: { refundStatus: "manual_settled" } }); }); }`),
    ).toEqual([{ mover: true, inTransaction: true, orderWrite: false }]);
    expect(
      fromSource(`async function f() { return prisma.$transaction(async (tx) => { await tx.orders.updateMany({ where: {}, data: { refundedMinor: 0 } }); await tx.order_cases.update({ where: {}, data: { refundStatus: "manual_settled" } }); }); }`),
    ).toEqual([{ mover: true, inTransaction: true, orderWrite: true }]);
  });

  it("follows a mover into a helper that opens the transaction", () => {
    // withRefundedMinor is the live case: its `precondition` callback holds the case write and
    // its `write` callback holds the order write, and the helper is what makes them one
    // transaction. Both halves are pinned, so the fallback cannot rot into a licence for an
    // inline transaction.
    expect(HELPER_BODIES.get("withRefundedMinor")).toContain("$transaction");
    expect(
      readFileSync(join(ROOT, "apps/order-service/src/utils/case-refund-reinstated.ts"), "utf8"),
    ).not.toContain("$transaction");
    expect(SITES.filter((site) => site.file.endsWith("case-refund-reinstated.ts"))).toEqual([
      expect.objectContaining({ inTransaction: true, orderWrite: true }),
    ]);
  });
});
