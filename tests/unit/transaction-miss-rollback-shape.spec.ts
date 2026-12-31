// Seven transactions write money or stock and then abort on a compare-and-set miss, and the rollback
// is what protects them. That protection was trusted because it was written, not because it had
// been observed. This file pins the shape that makes it true, per site, so an edit that turns a
// throw into a return - which commits the transaction in Prisma - reds here instead of shipping.
//
// What is measured rather than read: reconciliation.ts's close-lost-chargeback arm is driven for
// real by tests/unit/lost-chargeback-miss-rolls-back.spec.ts, which forces the miss through a
// transaction double and asserts nothing it wrote before the miss survived. That case is the
// measurement for the class; the six other sites below are pinned by shape, not by a case each,
// and this header says so rather than implying seven cases exist.
//
// Why shape is enough for the other six: Prisma commits an interactive transaction when the
// callback returns and discards it when the callback throws. So on a miss the question is only
// which of those two the miss arm does, and that is a property of the source.
//
// The classification fails closed. An arm that throws on one path and returns on another is a
// "returns" here, because the return is the direction that commits: an editor who wants a benign
// miss adds a return, and a rule that answered "throws" for the arm would wave it through.
//
// Each site pins two write sets, both read from the statements that run before the miss rather
// than from a window of text, so a file with two transactions cannot hand one site another's
// writes. The claim is the statement immediately before the miss - the write whose result the
// condition tests - and the two numbers are:
//   beforeClaim  every write up to but not including the claim: what a returning arm commits.
//   throughClaim the same set with the claim: the whole state the miss is judged against.
// Excluding the claim by position and not by model.verb matters: reconciliation.ts's re-arm and
// its claim are both orders.updateMany, and subtracting by verb deleted the re-arm from the set.
//
// Helpers are resolved through HELPER_WRITES below, declared once so that a helper growing a write
// is a one-line change a reviewer sees, and asserted against the helper's own body so the map
// cannot drift from the code. Three of the seven write through helpers that never name the client
// `tx` at the call site - releaseRefundedMinor takes it in an object, bumpWalletLock and
// recordOrderEvent take it positionally - so a scan that only read `tx.<model>.<verb>` in the
// callback would report empty at two sites and under-count at a third.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

const ROOT = join(__dirname, "..", "..");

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

const normalise = (text: string) => text.replace(/\s+/g, " ").trim();

/** The body of every named function in the tree, so the helper map can be checked against it. */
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

/**
 * What each helper writes through the transaction client it is handed.
 *
 * The map is the reviewable object this scan is built on. A helper that starts writing another
 * model is one line here, and the assertion below fails until the line is added.
 */
const HELPER_WRITES: Record<string, string[]> = {
  // order-refund-record.ts: the guarded decrement of the order's committed figure.
  releaseRefundedMinor: ["orders.updateMany"],
  // refunded-minor-write.ts: the one writer of the order's committed refund figure. A site routed
  // through it writes `orders` through this helper rather than through its own call, so the arm's
  // own list loses that write and this map is what keeps it counted.
  writeRefundedMinor: ["orders.updateMany"],
  // wallet-lock.ts: the serialization point, an upsert on the shop's lock row.
  bumpWalletLock: ["wallet_locks.upsert"],
  // order-events.ts: the guarded order write, then the event append after it matches.
  recordOrderEvent: ["order_events.create", "orders.updateMany"],
  // order-events.ts: the append itself, reached only from recordOrderEvent.
  append: ["order_events.create"],
  // order-refund-record.ts: the guarded increment of the order's committed figure.
  recordRefundedMinor: ["orders.updateMany"],
  // cases.ts: the reopen's refusals, which read the order and the shop's ledger and write nothing.
  reopenRefusalOf: [],
};

const WRITE_METHODS = ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"];
const WRITE_CALL = new RegExp(`(\\w+)\\.(\\w+)\\.(${WRITE_METHODS.join("|")})\\s*\\(`, "g");
// The event writer reaches its models through modelOf(db, "orders"), so a scan that only read
// `X.model.method(` would report that helper as writing nothing at all.
const MODEL_OF_CALL = new RegExp(
  `modelOf\\([^)]*?,\\s*"(\\w+)"\\s*\\)\\.(${WRITE_METHODS.join("|")})\\s*\\(`,
  "g",
);

/** Every write call in a piece of source, as `model.method`. */
const directWritesIn = (text: string): string[] => {
  const found: string[] = [];
  for (const match of text.matchAll(WRITE_CALL)) found.push(`${match[2]}.${match[3]}`);
  for (const match of text.matchAll(MODEL_OF_CALL)) found.push(`${match[1]}.${match[2]}`);
  return found;
};

/** Helpers called with the transaction client, positionally or in an object literal. */
const helpersCalledWithClient = (text: string): string[] => {
  const names = new Set<string>();
  for (const match of text.matchAll(/(\w+)\s*\(\s*(?:tx|client|db)\b/g)) names.add(match[1]);
  for (const match of text.matchAll(/(\w+)\s*\(\s*\{[^}]*\b(?:tx|client|db)\b/g)) names.add(match[1]);
  return [...names];
};

/** Everything a piece of statement text writes, in source order, each instance numbered within its
 *  name: `orders.updateMany#1`, `orders.updateMany#2`. The number is what makes two writes of the
 *  same model and verb two facts: reconciliation.ts's re-arm and its claim are both
 *  orders.updateMany, and a set of names cannot tell the one a return would commit from the one
 *  the condition tests. */
const writeInstances = (text: string): string[] => {
  const events: Array<{ index: number; writes: string[] }> = [];
  for (const match of text.matchAll(WRITE_CALL)) {
    events.push({ index: match.index ?? 0, writes: [`${match[2]}.${match[3]}`] });
  }
  for (const match of text.matchAll(MODEL_OF_CALL)) {
    events.push({ index: match.index ?? 0, writes: [`${match[1]}.${match[2]}`] });
  }
  for (const match of text.matchAll(/(\w+)\s*\(\s*(?:tx|client|db)\b/g)) {
    events.push({ index: match.index ?? 0, writes: HELPER_WRITES[match[1]] ?? [] });
  }
  for (const match of text.matchAll(/(\w+)\s*\(\s*\{[^}]*\b(?:tx|client|db)\b/g)) {
    events.push({ index: match.index ?? 0, writes: HELPER_WRITES[match[1]] ?? [] });
  }
  const counts = new Map<string, number>();
  const out: string[] = [];
  for (const event of events.sort((a, b) => a.index - b.index)) {
    for (const write of event.writes) {
      const next = (counts.get(write) ?? 0) + 1;
      counts.set(write, next);
      out.push(`${write}#${next}`);
    }
  }
  return out;
};

/** A helper's whole footprint, following the helpers it passes the client to. */
const resolvedWrites = (name: string, seen: Set<string> = new Set()): string[] => {
  if (seen.has(name)) return [];
  seen.add(name);
  const body = HELPER_BODIES.get(name);
  if (body === undefined) return [];
  const writes = directWritesIn(body);
  for (const helper of helpersCalledWithClient(body)) writes.push(...resolvedWrites(helper, seen));
  return [...new Set(writes)].sort();
};

/** What the miss arm does. Prisma commits on a return and discards on a throw. */
type MissArm = "throws" | "returns" | "falls-through";

type Site = {
  file: string;
  /** The compare-and-set condition, verbatim, whose then-block is the miss arm. */
  condition: string;
  /** What that arm must do. */
  expected: MissArm;
  /** What a returning arm would commit: the writes before the claim. */
  beforeClaim: string[];
  /** The same set with the claim, which is the statement immediately before the miss. */
  throughClaim: string[];
  reason: string;
};

const SITES: Site[] = [
  {
    file: "apps/order-service/src/controllers/order/cases.ts",
    condition: '!released.ok && released.reason === "conflict"',
    expected: "throws",
    beforeClaim: [],
    throughClaim: ["orders.updateMany#1"],
    reason:
      "The reopen's reservation release is a compare-and-set on the figure and the status the transaction read, and reopenRefusalOf above it only reads. The release is the claim this arm tests - it took the client in an object, wrote nothing, and answered conflict - so the set before the miss is empty; a conflict throws CASE_ORDER_MOVED and the reopen's writes roll back with it.",
  },
  {
    file: "apps/order-service/src/utils/case-decision.ts",
    condition: "released.count !== 1",
    expected: "throws",
    beforeClaim: ["order_cases.update#1", "case_events.create#1"],
    throughClaim: ["order_cases.update#1", "case_events.create#1", "orders.updateMany#1"],
    reason:
      "The lost-chargeback settle writes the case status and its event before it lowers the order's committed figure, and that guarded write is the claim. A miss throws, so both of those and the seller's ledger debit written after it are discarded.",
  },
  {
    file: "apps/order-service/src/utils/case-decision.ts",
    condition: "moved?.count !== 1",
    expected: "throws",
    beforeClaim: [
      "orders.updateMany#1",
      "orders.updateMany#2",
      "orders.updateMany#3",
      "orders.updateMany#4",
      "case_events.create#1",
    ],
    throughClaim: [
      "orders.updateMany#1",
      "orders.updateMany#2",
      "orders.updateMany#3",
      "orders.updateMany#4",
      "case_events.create#1",
      "order_cases.updateMany#1",
    ],
    reason:
      "The decision moves the case row last, and three guarded order writes can have run before it: the lost-chargeback branch's notice re-arm, its status clear, and the refundedMinor increment recordRefundedMinor makes. Only the branch the row takes runs, so the set is the worst case over them, which is the right question for a return: it commits whatever ran. A miss throws CASE_MOVED, so the increment and the event above it and the ledger row beside it never commit over a case another decision owns. The branch's reservation release is not in this list because it is not the arm's own call any more: it goes through writeRefundedMinor, which the helper map above resolves to the same orders write, so a return still commits it and the map is where that is counted.",
  },
  {
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    condition: "closed.count !== 1",
    expected: "throws",
    beforeClaim: ["chargeback_disputes.upsert#1", "orders.updateMany#1", "orders.updateMany#2"],
    throughClaim: ["chargeback_disputes.upsert#1", "orders.updateMany#1", "orders.updateMany#2", "orders.updateMany#3"],
    reason:
      "Four writes run before the miss. The dispute record comes first, and it is here because row 2301 moved it: it used to be written on the module client before the transaction opened, so a close that failed after it left a row saying the bank kept the money over an order that still read as unresolved. It is inside this commit now, which makes it one more thing a return from this arm would commit. Then three orders.updateMany writes: the close re-arms the hand-refund notice - conditionally, only while the row still reads manual_pending - releases the reservation through releaseRefundedMinor, and then writes the loss, which is the claim. They share a model and a verb, which is why the set is counted by instance and not by name: a return here would commit the cleared notice and the release on a row that still holds the refund. This is the arm the drive case measures: tests/unit/lost-chargeback-miss-rolls-back.spec.ts, named in this file's header, which forces the miss through a transaction double and asserts nothing it wrote before the miss survived.",
  },
  {
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    condition: "besideClosed.count !== 1",
    expected: "throws",
    beforeClaim: [],
    throughClaim: ["orders.updateMany#1"],
    reason:
      "The beside-refund close is a second transaction in the same file and a claim of its own: the row's status, the stamp, and the dispute stamp's clause, in the one update that also writes the loss figure beside a refund it does not touch. It is the first statement of its commit, so the set before the miss is empty and the claim is the whole of it - the dispute record marked lost and the chargeback_lost event are written after it, and a throw discards both. The condition carries its own variable name because two arms in one file under one name is a site this register cannot tell apart, which is the case it fails on rather than folding one into the other.",
  },
  {
    file: "apps/order-service/src/utils/withdrawal-decide.ts",
    condition: "claimed?.count !== 1",
    expected: "returns",
    beforeClaim: ["wallet_locks.upsert#1"],
    throughClaim: ["wallet_locks.upsert#1", "withdrawal_requests.updateMany#1"],
    reason:
      "The pay transaction's claim is the only write that touches money, and the only thing before it is the wallet lock bump bumpWalletLock makes through the same client. Returning answers the caller with the row it re-read - paid, or lost - and commits the bump, which is a serial rather than money.",
  },
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    condition: "reverted.count !== 1",
    expected: "returns",
    beforeClaim: [],
    throughClaim: ["order_events.create#1", "orders.updateMany#1"],
    reason:
      "recordOrderEvent appends the order event only after its guarded order write matches, so a miss means the event was never written and the stock and coupon work below never ran. The claim is the event writer itself, which is why the set through it holds both of its writes while the set before it is empty - the append-order case below is what pins that.",
  },
];

/** Every `$transaction(...)` callback in a file. */
const transactionCallbacks = (source: ts.SourceFile): ts.Node[] => {
  const callbacks: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "$transaction"
    ) {
      const [callback] = node.arguments;
      if (callback) callbacks.push(callback);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return callbacks;
};

const inside = (node: ts.Node, container: ts.Node): boolean => {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (current === container) return true;
  }
  return false;
};

const contains = (node: ts.Node, test: (child: ts.Node) => boolean): boolean => {
  let found = false;
  const visit = (child: ts.Node) => {
    if (found) return;
    if (test(child)) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
};

/** Fails closed: a return anywhere in the arm means the arm can commit. */
const classify = (arm: ts.Node): MissArm => {
  if (contains(arm, (child) => ts.isReturnStatement(child))) return "returns";
  if (contains(arm, (child) => ts.isThrowStatement(child))) return "throws";
  return "falls-through";
};

/** The statements that run before the miss, outermost block first, the claim last. */
const statementsBefore = (callback: ts.Node, miss: ts.Node): ts.Node[] => {
  const chain: ts.Node[] = [];
  let child: ts.Node = miss;
  for (let current: ts.Node | undefined = miss.parent; current; child = current, current = current.parent) {
    if (ts.isBlock(current)) {
      const statements = [...current.statements];
      const index = statements.indexOf(child as ts.Statement);
      if (index > 0) chain.unshift(...statements.slice(0, index));
    }
    if (current === callback) break;
  }
  return chain;
};

type Found = {
  file: string;
  condition: string;
  arm: MissArm;
  beforeClaim: string[];
  throughClaim: string[];
  helpers: string[];
};

const findArms = (site: Site): Found[] => {
  const { source } = parsed.find((entry) => relative(ROOT, entry.file) === site.file)!;
  const callbacks = transactionCallbacks(source);
  const arms: Found[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIfStatement(node) && normalise(node.expression.getText(source)) === normalise(site.condition)) {
      const owner = callbacks.find((callback) => inside(node, callback));
      if (owner) {
        // The claim is the last statement before the miss, and the two sets below are split on
        // that position: beforeClaim is what a returning arm commits, throughClaim adds the write
        // whose result the condition tests. There is no claim identity to keep here - the split is
        // positional, which is the point, so two writes of one model and verb stay two writes.
        const statements = statementsBefore(owner, node);
        const beforeText = statements
          .slice(0, -1)
          .map((statement) => statement.getText(source))
          .join("\n");
        const throughText = statements.map((statement) => statement.getText(source)).join("\n");
        arms.push({
          file: site.file,
          condition: normalise(site.condition),
          arm: classify(node.thenStatement),
          beforeClaim: writeInstances(beforeText),
          throughClaim: writeInstances(throughText),
          helpers: helpersCalledWithClient(throughText),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return arms;
};

const identityOf = (site: Site) => `${site.file} :: ${site.condition}`;

describe("a compare-and-set miss inside a money transaction", () => {
  it("names seven sites, and each one is found exactly once", () => {
    // A duplicated condition is a site this file cannot name, so it fails here rather than being
    // folded into its neighbour: the count is the assertion, not merely that something was found.
    expect(SITES).toHaveLength(7);
    expect(SITES.map((site) => ({ site: identityOf(site), arms: findArms(site).length }))).toEqual(
      SITES.map((site) => ({ site: identityOf(site), arms: 1 })),
    );
  });

  it("throws on every miss that has money or stock behind it, and returns only where it commits nothing", () => {
    expect(
      SITES.map((site) => {
        const arms = findArms(site);
        return { site: identityOf(site), arm: arms.length === 1 ? arms[0].arm : `${arms.length} arms` };
      }),
    ).toEqual(SITES.map((site) => ({ site: identityOf(site), arm: site.expected })));
  });

  it("pins exactly what runs before the claim, and what the claim adds", () => {
    for (const site of SITES) {
      const arms = findArms(site);
      const found = arms.length === 1 ? arms[0] : null;
      expect({ site: identityOf(site), beforeClaim: found?.beforeClaim, throughClaim: found?.throughClaim }).toEqual({
        site: identityOf(site),
        beforeClaim: site.beforeClaim,
        throughClaim: site.throughClaim,
      });
    }
  });

  it("keeps the helper map honest against the helpers' own bodies", () => {
    // The map is only worth reading if it is true: a helper that stops writing, or starts writing
    // another model - directly or through another mapped helper - has to move this map in the same
    // commit.
    for (const [helper, expected] of Object.entries(HELPER_WRITES)) {
      expect({ helper, found: HELPER_BODIES.has(helper) }).toEqual({ helper, found: true });
      expect({ helper, writes: resolvedWrites(helper) }).toEqual({ helper, writes: expected });
    }
  });

  it("refuses a writing helper it has no map for, on the path to a miss", () => {
    // A helper that writes through the client and is not in the map is a write this file would
    // report as absent. Every helper the path to one of these misses passes the client to, whose
    // body writes something, has to be named - the ones that only read are free.
    const unmapped: string[] = [];
    for (const site of SITES) {
      for (const arm of findArms(site)) {
        for (const helper of arm.helpers) {
          if (!(helper in HELPER_WRITES) && resolvedWrites(helper).length > 0) {
            unmapped.push(`${site.file} :: ${helper} -> ${resolvedWrites(helper).join(",")}`);
          }
        }
      }
    }
    expect(unmapped).toEqual([]);
  });

  it("makes every returning arm carry the reason its return commits nothing", () => {
    const returning = SITES.filter((site) => site.expected === "returns");
    expect(returning).toHaveLength(2);
    for (const site of returning) {
      // Twelve words is the same floor the case-refund-status scan uses: enough that the sentence
      // has to say what was written before the miss, which is the whole question.
      expect({ site: site.file, words: site.reason.trim().split(/\s+/).length }).toEqual({
        site: site.file,
        words: expect.any(Number),
      });
      expect(site.reason.trim().split(/\s+/).length).toBeGreaterThanOrEqual(12);
    }
  });

  it("pins that the order event is appended only after the guarded write matched", () => {
    // The undo's returning arm is safe because of another file: recordOrderEvent returns before
    // appending when its claim misses, so the undo commits an order row that was never touched
    // and an event that was never written. Reversing those two would make the return commit a
    // false event in the money log, and this is the assertion that would red.
    const { source } = parsed.find((entry) => relative(ROOT, entry.file).endsWith("utils/order-events.ts"))!;
    let missIndex = -1;
    let appendIndex = -1;
    const visit = (node: ts.Node) => {
      if (
        ts.isIfStatement(node) &&
        normalise(node.expression.getText(source)) === "claimed.count !== 1" &&
        missIndex < 0 &&
        contains(node.thenStatement, (child) => ts.isReturnStatement(child))
      ) {
        missIndex = node.getStart(source);
      }
      if (
        appendIndex < 0 &&
        ts.isAwaitExpression(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "append"
      ) {
        appendIndex = node.getStart(source);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(missIndex).toBeGreaterThan(-1);
    expect(appendIndex).toBeGreaterThan(-1);
    expect(missIndex).toBeLessThan(appendIndex);
  });
});

describe("what the scan can see", () => {
  const classifySource = (body: string) => {
    const source = ts.createSourceFile(
      "fixture.ts",
      `async function f(tx) { await prisma.$transaction(async (tx) => { ${body} }); }`,
      ts.ScriptTarget.Latest,
      true,
    );
    let arm: MissArm | null = null;
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) && normalise(node.expression.getText(source)) === "claimed.count !== 1") {
        arm = classify(node.thenStatement);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return arm;
  };

  it("reads a throw, a return, and a miss arm that does neither", () => {
    expect(classifySource(`if (claimed.count !== 1) { throw new Error("moved"); }`)).toBe("throws");
    expect(classifySource(`if (claimed.count !== 1) { return null; }`)).toBe("returns");
    expect(classifySource(`if (claimed.count !== 1) { log.warning("moved"); }`)).toBe("falls-through");
  });

  it("answers returns for an arm that returns on one path and throws on another", () => {
    // The shape an editor reaches for when a miss is sometimes benign: the return is the path that
    // commits, so the arm has to be judged by it. Answering "throws" here - which this scan used to
    // do - waves through exactly the defect the file exists to catch.
    expect(classifySource(`if (claimed.count !== 1) { if (soft) return null; throw new Error("moved"); }`)).toBe(
      "returns",
    );
    expect(classifySource(`if (claimed.count !== 1) { throw new Error("moved"); }`)).toBe("throws");
  });

  it("collects the statements before the miss, the claim last, and resolves a helper's writes", () => {
    const text = `async function f(tx) { await prisma.$transaction(async (tx) => {
      await tx.orders.updateMany({ where: {}, data: {} });
      await bumpWalletLock(tx, "shop-1");
      const claimed = await tx.withdrawal_requests.updateMany({ where: {}, data: {} });
      if (claimed.count !== 1) { throw new Error("moved"); }
    }); }`;
    const source = ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true);
    const [callback] = transactionCallbacks(source);
    let statements: ts.Node[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) && normalise(node.expression.getText(source)) === "claimed.count !== 1") {
        statements = statementsBefore(callback, node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(statements).toHaveLength(3);
    expect(writeInstances(statements.slice(0, -1).map((statement) => statement.getText(source)).join("\n"))).toEqual([
      "orders.updateMany#1",
      "wallet_locks.upsert#1",
    ]);
    expect(writeInstances(statements.map((statement) => statement.getText(source)).join("\n"))).toEqual([
      "orders.updateMany#1",
      "wallet_locks.upsert#1",
      "withdrawal_requests.updateMany#1",
    ]);
  });

  it("reads one transaction's writes when a file holds two", () => {
    // The window a text offset would land in the wrong block: the first transaction's writes must
    // not appear in the second site's set.
    const text = `async function f(tx) {
      await prisma.$transaction(async (tx) => { await tx.coupons.updateMany({ where: {}, data: {} }); });
      await prisma.$transaction(async (tx) => {
        await tx.orders.updateMany({ where: {}, data: {} });
        const claimed = await tx.withdrawal_requests.updateMany({ where: {}, data: {} });
        if (claimed.count !== 1) { throw new Error("moved"); }
      });
    }`;
    const source = ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true);
    const callbacks = transactionCallbacks(source);
    expect(callbacks).toHaveLength(2);
    let through: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) && normalise(node.expression.getText(source)) === "claimed.count !== 1") {
        const owner = callbacks.find((callback) => inside(node, callback))!;
        through = writeInstances(statementsBefore(owner, node).map((statement) => statement.getText(source)).join("\n"));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(through).toEqual(["orders.updateMany#1", "withdrawal_requests.updateMany#1"]);
  });

  it("counts two writes of the same model and verb as two instances", () => {
    // The reconciliation shape: a re-arm and a claim that are both orders.updateMany. A set of
    // names collapses them, and a return at the claim would commit the re-arm unseen.
    const text = `async function f(tx) { await prisma.$transaction(async (tx) => {
      await tx.orders.updateMany({ where: {}, data: { refundNotifiedAt: null } });
      const closed = await tx.orders.updateMany({ where: {}, data: {} });
      if (closed.count !== 1) { throw new Error("moved"); }
    }); }`;
    const source = ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true);
    const [callback] = transactionCallbacks(source);
    let before: string[] = [];
    let through: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) && normalise(node.expression.getText(source)) === "closed.count !== 1") {
        const statements = statementsBefore(callback, node);
        before = writeInstances(statements.slice(0, -1).map((statement) => statement.getText(source)).join("\n"));
        through = writeInstances(statements.map((statement) => statement.getText(source)).join("\n"));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(before).toEqual(["orders.updateMany#1"]);
    expect(through).toEqual(["orders.updateMany#1", "orders.updateMany#2"]);
  });
});
