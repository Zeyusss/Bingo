// Row 2059: the protection on a lowering write of `refundedMinor` is an argument each write
// passes, not a property of the column.
//
// A write that can lower the figure needs two things: a `where` that only matches a row in a
// reservation state, and a floor at what actually settled, so a reservation containing
// provider money cannot be taken below it. Neither is visible to the compiler, and a suite
// that does not drive a refunded row through that particular write cannot see the status
// clause either. A later cut adding a fifth lowering write would inherit neither.
//
// This guard parses the sources with TypeScript rather than reading them as text. The first
// two versions matched patterns over lines, and each was wrong in ways that mattered: a value
// that started on the next line was skipped, a name assigned forty lines above was not
// resolved and the site was dropped silently, a comment naming the clause satisfied the rule,
// and a correct write was red because its floor named a marker the rule did not know. Parsing
// removes all four classes: the value is the initializer, the name is resolved through its
// declaration, and the clause is read from the `where` object.
//
// What it does NOT do, said here rather than discovered later: a call to a function that is
// imported rather than declared in the file cannot be followed, so it is treated as a raiser.
// A lowering helper imported from elsewhere would be missed. Every local function is
// followed, and a bare name that cannot be resolved is reported rather than dropped.
//
// What each rule reads, and where the scan stops.
//
// A site is the initializer of a `refundedMinor` assignment inside the `data` of an update,
// updateMany or create call, including one nested in a spread or a conditional arm, and
// including a `data` written as a name or as the shorthand `{ where, data }`. A name is resolved
// by scope: a binding declared in a function that does not contain the reference is a different
// name, so two functions that both call their payload `data` are judged by their own arithmetic.
// A call to a function declared outside the file is read as a raiser and named in the
// completeness case rather than dropped.
//
// What counts as a lowering write: a subtraction, whatever its operands are called; an object
// literal with `decrement`, or with an `increment` carrying a negative amount; a Math.max; a
// negation. An addition is provably not one.
//
// The status rule: the where compares refundStatus to something - the shared clause, a call to
// it, the status the arm was taken on, an inline filter over holding states such as
// `{ notIn: [...] }` or `{ equals: "manual_pending" }`, or a literal that is one of
// RESERVATION_HOLDING_REFUND_STATUSES read from case-release.ts. A filter or literal naming a
// state outside that list is not a pin: `{ equals: "refunded" }` pins the exact state the clause
// exists to exclude.
//
// The floor rule, with the default inverted: an argument counts as the floor only when it is
// provably a read - a property read of any object, a name bound to one (including a destructured
// binding, which is a property read of what it was destructured from), arithmetic over such
// values, or a numeric coercion of them. Everything else reds. That is the direction a guard has
// to fail in, and it closes the class rather than the next spelling: `Math.max(a - b, 0)`,
// `(0)`, `Number("0")`, `+0`, `(0 as number)`, `Math.abs(0)` and an untraceable `floor` parameter
// all red, because none of them is a read of anything. `Math.max(reserved - release, marker)` is
// a floor whatever the marker is called, because the marker resolves to a read.
//
// Two limits of that rule, said here so a reader does not treat them as proven. "Read" means a
// property read of any object: the scan cannot tell which object is the row, so
// `({ zero: 0 }).zero` counts as a read too. And a conditional counts when one of its branches is
// a read, because the other branch is what the author wrote for the row that has nothing yet -
// the scan cannot tell whether the condition is the one that decides the money, so a conditional
// floor is accepted rather than proven. Requiring every branch to be a read was tried and it reds
// a correct site whose floor legitimately carries a `: 0` branch.
//
// All five real sites pass the inverted rule without being loosened for, which is the evidence
// that it is a rule about reads and not a list of spellings.
// The shapes this scan does NOT see, each of which will pass unguarded: an `upsert`'s create and
// update payloads, a write whose call arguments are given as names rather than literals, and a
// `data` built by a call such as `data: buildPayload(...)`. A figure produced by an imported
// helper is read as a raiser, and that one is at least reported by the completeness case.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

const ROOT = join(__dirname, "..", "..");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    if (["node_modules", ".git", "dist", "coverage"].includes(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.(spec|test)\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
};

const WRITE_CALLS = new Set(["update", "updateMany", "create", "upsert"]);

/** The one writer the sites are routed through. A call to it writes the column, so it is a site:
 *  the figure is its `value`, and the claim it runs under is its `where`. Without this the walk
 *  loses a site the moment the site is routed, and a population that shrinks silently is the
 *  failure this scan exists to prevent - applied to the scan itself. */
const CHOKEPOINT = "writeRefundedMinor";

type Judgement = { lowering: boolean; expr: string; why?: string; node?: ts.Expression };

const propertyOf = (object: ts.ObjectLiteralExpression, name: string) =>
  object.properties.find(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) && property.name.getText() === name,
  );

/** The value of a property, whether it is written `where: x` or the shorthand `{ where }`. A
 *  shorthand's value is the identifier itself. */
/** The states `reservationHoldingStatusClause` is built from, read from the file that defines
 *  them. A literal status is a pin only when it is one of these: `refundStatus: "refunded"` pins
 *  the exact state the clause exists to exclude. */
const holdingStatuses = (): Set<string> => {
  const file = join(ROOT, "apps/order-service/src/utils/case-release.ts");
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const values = new Set<string>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText() === "RESERVATION_HOLDING_REFUND_STATUSES" &&
      node.initializer
    ) {
      // The list is written `[...] as const`, so the array sits under an assertion.
      let initializer: ts.Expression = node.initializer;
      while (ts.isAsExpression(initializer) || ts.isParenthesizedExpression(initializer)) {
        initializer = initializer.expression;
      }
      if (!ts.isArrayLiteralExpression(initializer)) {
        ts.forEachChild(node, visit);
        return;
      }
      for (const element of initializer.elements) {
        if (ts.isStringLiteral(element)) values.add(element.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return values;
};

const valueOf = (object: ts.ObjectLiteralExpression, name: string): ts.Expression | null => {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && property.name.getText() === name) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.name.getText() === name) return property.name;
  }
  return null;
};

type Binding = { name: string; value: ts.Expression; scope: ts.Node };

/** The declarations of one file, each with the function it was declared in. Resolution is by
 *  scope, not by name alone: two functions that both call their payload `data` are two different
 *  bindings, and a file-wide map keyed on the text made the last one win for both - an unsafe
 *  write judged against another function's arithmetic, with the suite green. */
const fileFunctions = (source: ts.SourceFile) => {
  const functions: Binding[] = [];
  const variables: Binding[] = [];
  const bound: Array<{ name: string; scope: ts.Node }> = [];
  const visit = (node: ts.Node, scope: ts.Node) => {
    const inner = ts.isFunctionLike(node) ? node : scope;
    if (ts.isFunctionDeclaration(node) && node.name) {
      functions.push({ name: node.name.getText(), value: node as unknown as ts.Expression, scope });
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) bound.push({ name: element.name.getText(), scope: inner });
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.getText();
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        functions.push({ name, value: node.initializer as unknown as ts.Expression, scope: inner });
      } else {
        variables.push({ name, value: node.initializer, scope: inner });
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, inner);
    });
  };
  visit(source, source);
  return { functions, variables, bound };
};

type Context = ReturnType<typeof fileFunctions>;

/** The innermost binding of `name` whose scope contains the reference. A binding declared in a
 *  function that does not contain the reference is a different name. */
const resolve = (bindings: Binding[], name: string, at: ts.Node): ts.Expression | null => {
  const position = at.getStart();
  const candidates = bindings.filter(
    (binding) =>
      binding.name === name && binding.scope.getStart() <= position && position <= binding.scope.getEnd(),
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.scope.getStart() - a.scope.getStart());
  return candidates[0].value;
};

/** Judges the expression that produces the written figure. */
const judge = (
  expr: ts.Expression,
  context: Context,
  depth = 0,
): Judgement => {
  const text = expr.getText();
  if (depth > 6) return { lowering: false, expr: text, why: "resolution went too deep" };

  if (ts.isConditionalExpression(expr)) {
    const whenTrue = judge(expr.whenTrue, context, depth + 1);
    const whenFalse = judge(expr.whenFalse, context, depth + 1);
    return {
      lowering: whenTrue.lowering || whenFalse.lowering,
      expr: text,
      why: whenTrue.why ?? whenFalse.why,
      node: whenTrue.lowering ? whenTrue.node : whenFalse.node,
    };
  }
  if (ts.isParenthesizedExpression(expr)) return judge(expr.expression, context, depth + 1);
  if (ts.isObjectLiteralExpression(expr)) {
    if (propertyOf(expr, "decrement")) return { lowering: true, expr: text, node: expr };
    const increment = propertyOf(expr, "increment");
    if (increment) {
      const amount = increment.initializer;
      const negative =
        (ts.isPrefixUnaryExpression(amount) && amount.operator === ts.SyntaxKind.MinusToken) ||
        (ts.isNumericLiteral(amount) && Number(amount.text) < 0);
      if (negative) return { lowering: true, expr: text, node: expr };
    }
    return { lowering: false, expr: text, node: expr };
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken) {
    return { lowering: true, expr: text, node: expr };
  }
  if (ts.isBinaryExpression(expr)) {
    // A subtraction is a lowering write whatever its names: `balance - input.amountMinor` takes
    // the column down and no filter over the operands' names can see that. The name filter this
    // replaces did exactly that, and read a subtraction over unrelated names as not a write at
    // all. An addition is provably not a lowering write; anything else is not read as one.
    return { lowering: expr.operatorToken.kind === ts.SyntaxKind.MinusToken, expr: text, node: expr };
  }
  if (ts.isIdentifier(expr)) {
    const variable = resolve(context.variables, text, expr);
    if (variable) return judge(variable, context, depth + 1);
    if (context.bound.some((binding) => binding.name === text)) {
      return {
        lowering: false,
        expr: text,
        why: `\`${text}\` is declared by a destructuring this scan does not follow`,
      };
    }
    return { lowering: false, expr: text, why: `\`${text}\` is not declared in this file` };
  }
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression.getText();
    const declared = resolve(context.functions, callee, expr) as ts.FunctionLikeDeclaration | null;
    if (declared) {
      // A local function: judge what it returns.
      let returned: ts.Expression | undefined;
      const visit = (node: ts.Node) => {
        if (returned) return;
        if (ts.isReturnStatement(node) && node.expression) returned = node.expression;
        ts.forEachChild(node, visit);
      };
      visit(declared);
      if (returned) return judge(returned, context, depth + 1);
      return { lowering: false, expr: text, why: `\`${callee}\` returns nothing this scan can read` };
    }
    if (/Math\.max/.test(callee)) return { lowering: true, expr: text, node: expr };
    return { lowering: false, expr: text, why: `\`${callee}\` is not declared in this file, so it is read as a raiser` };
  }
  return { lowering: false, expr: text };
};

/** The nearest named function a write sits in, so a site can be named without its line number.
 *  Line numbers move whenever anything above them is edited - an unrelated comment was enough to
 *  red this file once - and a required check that reds on an unrelated edit gets bumped instead of
 *  read. A function name moves only when the code moves. */
const scopeOf = (node: ts.Node): string => {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) && at.name) return at.name.getText();
    if (ts.isMethodDeclaration(at) && at.name) return at.name.getText();
    // Only a binding that holds a function names a scope: the `data:` property a write sits in
    // is not a name that survives a refactor, and every site would read as "data".
    const holdsFunction = (init?: ts.Expression) =>
      Boolean(init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)));
    if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && holdsFunction(at.initializer))
      return at.name.getText();
    if (ts.isPropertyAssignment(at) && ts.isIdentifier(at.name) && holdsFunction(at.initializer))
      return at.name.getText();
    if (ts.isSourceFile(at)) break;
  }
  return "<top level>";
};

type Site = {
  file: string;
  line: number;
  scope: string;
  where: ts.ObjectLiteralExpression | null;
  judgement: Judgement;
  context: Context;
};

/** Every `refundedMinor` assignment inside a `data:` payload, including ones nested in a spread
 *  or a conditional arm. A nested call is its own site, so the walk stops there. */
const figureWritesIn = (node: ts.Node, out: ts.PropertyAssignment[] = []): ts.PropertyAssignment[] => {
  if (ts.isPropertyAssignment(node) && node.name.getText() === "refundedMinor") {
    out.push(node);
    return out;
  }
  if (ts.isCallExpression(node)) return out;
  // The callback must not return the array: forEachChild stops at the first truthy return, which
  // would end the walk after one property and silently drop every write after it.
  ts.forEachChild(node, (child) => {
    figureWritesIn(child, out);
  });
  return out;
};

/** A `where` or a `data` written as a name is read through its declaration; a conditional is
 *  read through both arms. Anything else is reported as unreadable rather than guessed at. */
const resolveObject = (
  expr: ts.Expression,
  context: Context,
  depth: number,
): ts.ObjectLiteralExpression | null => {
  if (depth > 6) return null;
  if (ts.isObjectLiteralExpression(expr)) return expr;
  if (ts.isParenthesizedExpression(expr)) return resolveObject(expr.expression, context, depth + 1);
  if (ts.isIdentifier(expr)) {
    const variable = resolve(context.variables, expr.getText(), expr);
    return variable ? resolveObject(variable, context, depth + 1) : null;
  }
  if (ts.isConditionalExpression(expr)) {
    return resolveObject(expr.whenTrue, context, depth + 1) ?? resolveObject(expr.whenFalse, context, depth + 1);
  }
  return null;
};

const sitesInFile = (file: string, source: ts.SourceFile): Site[] => {
  const found: Site[] = [];
  const context = fileFunctions(source);
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      (node.expression.getText().split(".").pop() ?? "") === CHOKEPOINT &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      // The chokepoint takes the figure as `value` rather than as a `refundedMinor` property, and
      // the expression it is given is the same one the site used to write directly - so it is
      // judged by the same rules, and a site that moves into the writer keeps its place here.
      const payload = node.arguments[0];
      const figure = valueOf(payload, "value");
      const whereValue = valueOf(payload, "where");
      const where = whereValue ? resolveObject(whereValue, context, 0) : null;
      if (figure) {
        const judgement = judge(figure, context);
        const line = source.getLineAndCharacterOfPosition(figure.getStart()).line + 1;
        found.push({ file: relative(ROOT, file), line, scope: scopeOf(figure), where, judgement, context });
      }
    }
    if (
      ts.isCallExpression(node) &&
      WRITE_CALLS.has(node.expression.getText().split(".").pop() ?? "") &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const payload = node.arguments[0];
      const dataValue = valueOf(payload, "data");
      const data = dataValue ? resolveObject(dataValue, context, 0) : null;
      const whereValue = valueOf(payload, "where");
      const where = whereValue ? resolveObject(whereValue, context, 0) : null;
      if (dataValue && data) {
        for (const write of figureWritesIn(data)) {
          const judgement = judge(write.initializer, context);
          const line = source.getLineAndCharacterOfPosition(write.getStart()).line + 1;
          found.push({ file: relative(ROOT, file), line, scope: scopeOf(write), where, judgement, context });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

const sites = (): Site[] => {
  const found: Site[] = [];
  for (const top of ["apps", "packages"]) {
    for (const file of walk(join(ROOT, top))) {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      found.push(...sitesInFile(file, source));
    }
  }
  return found;
};

/** Collects every `refundStatus` assignment anywhere in a `where`, including ones inside a
 *  conditional spread: the chargeback close pins the status it took the arm on from inside
 *  `...(abandonedRefund ? { refundStatus: ... } : {})`. */
const statusPinsIn = (node: ts.Node, out: ts.Expression[] = []): ts.Expression[] => {
  if (ts.isPropertyAssignment(node) && node.name.getText() === "refundStatus") {
    out.push(node.initializer);
    return out;
  }
  ts.forEachChild(node, (child) => {
    statusPinsIn(child, out);
  });
  return out;
};

const emptiesTheStatus = (expr: ts.Expression): boolean =>
  expr.kind === ts.SyntaxKind.NullKeyword ||
  (ts.isIdentifier(expr) && expr.getText() === "undefined") ||
  (ts.isStringLiteral(expr) && expr.text === "");

/** Whether a `not` value excludes only states the clause does not protect. */
const excludesOnlyNonHolding = (value: ts.Expression, holding: Set<string>): boolean => {
  if (ts.isStringLiteral(value)) return !holding.has(value.text);
  if (ts.isObjectLiteralExpression(value)) {
    for (const property of value.properties) {
      if (!ts.isPropertyAssignment(property)) return false;
      const name = property.name.getText();
      if (name === "equals") {
        if (!ts.isStringLiteral(property.initializer) || holding.has(property.initializer.text)) return false;
      } else if (name === "in") {
        const list = property.initializer;
        if (!ts.isArrayLiteralExpression(list) || list.elements.length === 0) return false;
        for (const element of list.elements) {
          if (!ts.isStringLiteral(element) || holding.has(element.text)) return false;
        }
      } else {
        return false;
      }
    }
    return value.properties.length > 0;
  }
  return false;
};

/** Whether an inline `refundStatus` filter compares the column to holding states. */
const filterPinsHolding = (filter: ts.ObjectLiteralExpression, holding: Set<string>): boolean => {
  let sawOne = false;
  for (const property of filter.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const name = property.name.getText();
    const value = property.initializer;
    if (name === "equals") {
      if (!ts.isStringLiteral(value) || !holding.has(value.text)) return false;
      sawOne = true;
    } else if (name === "not") {
      // `not` is an exclusion, not an equality: `{ not: "refunded" }` is `{ notIn: ["refunded"] }`,
      // and excluding a state the clause protects is the unsafe direction. Prisma also accepts
      // the exclusion one level in, `{ not: { in: ["refunded"] } }`, which is the same filter.
      if (!excludesOnlyNonHolding(value, holding)) return false;
      sawOne = true;
    } else if (name === "in") {
      if (!ts.isArrayLiteralExpression(value) || value.elements.length === 0) return false;
      for (const element of value.elements) {
        if (!ts.isStringLiteral(element) || !holding.has(element.text)) return false;
      }
      sawOne = true;
    } else if (name === "notIn") {
      // The mirror of `in`: every state this excludes has to be one that is not a holding state,
      // because excluding a holding state admits exactly the row the clause exists to protect.
      if (!ts.isArrayLiteralExpression(value) || value.elements.length === 0) return false;
      for (const element of value.elements) {
        if (!ts.isStringLiteral(element) || holding.has(element.text)) return false;
      }
      sawOne = true;
    } else {
      return false;
    }
  }
  return sawOne;
};

const pinsReservationStatus = (site: Site): boolean => {
  if (!site.where) return false;
  // A spread carrying the clause is a pin in its own right: `...reservationHoldingStatusClause(x)`.
  const spreadsTheClause = site.where.properties.some(
    (property) =>
      ts.isSpreadAssignment(property) && /reservationHoldingStatusClause/.test(property.expression.getText()),
  );
  if (spreadsTheClause) return true;
  const pins = statusPinsIn(site.where).filter((initializer) => !emptiesTheStatus(initializer));
  const holding = holdingStatuses();
  return pins.some(
    (initializer) =>
      // A literal is a pin only when it is a reservation-holding state: `refundStatus:
      // "refunded"` pins the exact state the clause exists to exclude.
      (ts.isStringLiteral(initializer) && holding.has(initializer.text)) ||
      (ts.isNoSubstitutionTemplateLiteral(initializer) && holding.has(initializer.text)) ||
      /reservationHoldingStatusClause/.test(initializer.getText()) ||
      // An inline filter over the column compares the status to a set of states, but only when
      // the set is the holding one: `{ equals: "refunded" }` pins the exact state the clause
      // exists to exclude, and `{ in: ["refunded"] }` does the same.
      (ts.isObjectLiteralExpression(initializer) && filterPinsHolding(initializer, holding)) ||
      // The status the arm was taken on, read from the row before the write. Statically this is
      // an expression, not a known state: what the guard can say is that the where compares the
      // column to a value the arm carries, rather than emptying it.
      ts.isPropertyAccessExpression(initializer),
  );
};

/** Whether an expression is provably a read of some object.
 *
 *  This is the inverted default the floor rule needs. Enumerating what counts as a literal fails
 *  open: every spelling the list does not name - `+0`, `(0 as number)`, `Math.abs(0)`, a `floor`
 *  parameter - falls through as "not a literal", which the floor rule reads as proof of a floor.
 *  So a floor argument has to be provably a read: a property read of any object, a name bound to
 *  one, arithmetic over such values, or a numeric coercion of them. Anything this cannot trace is
 *  not a floor, and the site reds. A guard should fail in the direction that stops a write.
 *
 *  It cannot tell which object is the row, so a property read of a literal object counts too; and
 *  a conditional counts when one branch is a read. Both limits are in the header as well. */
const readFromRow = (expr: ts.Expression, context: Context, depth = 0): boolean => {
  if (depth > 6) return false;
  if (ts.isParenthesizedExpression(expr)) return readFromRow(expr.expression, context, depth + 1);
  // A conditional is provable when one of its branches is a read: the other branch is what the
  // author wrote for the case where the row has nothing yet. The scan cannot tell whether the
  // condition is the one that decides the money, so this accepts rather than proves.
  if (ts.isConditionalExpression(expr)) {
    return readFromRow(expr.whenTrue, context, depth + 1) || readFromRow(expr.whenFalse, context, depth + 1);
  }
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) return true;
  if (ts.isIdentifier(expr)) {
    const value = resolve(context.variables, expr.getText(), expr);
    if (value) return readFromRow(value, context, depth + 1);
    // `const { refundSettledMinor } = input` is a read of `input.refundSettledMinor`: the binding
    // knows the property key, so a destructured name is a property read like any other. Leaving
    // it unresolved red a correct floor, which is the failure mode that gets a guard disabled.
    const position = expr.getStart();
    return context.bound.some(
      (binding) =>
        binding.name === expr.getText() &&
        binding.scope.getStart() <= position &&
        position <= binding.scope.getEnd(),
    );
  }
  if (ts.isBinaryExpression(expr)) {
    const operator = expr.operatorToken.kind;
    const arithmetic = new Set([
      ts.SyntaxKind.PlusToken,
      ts.SyntaxKind.MinusToken,
      ts.SyntaxKind.AsteriskToken,
      ts.SyntaxKind.SlashToken,
      ts.SyntaxKind.PercentToken,
      ts.SyntaxKind.QuestionQuestionToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
    ]);
    if (!arithmetic.has(operator)) return false;
    return readFromRow(expr.left, context, depth + 1) || readFromRow(expr.right, context, depth + 1);
  }
  if (
    ts.isCallExpression(expr) &&
    /^(Number|Math\.(round|floor|ceil|abs|max|min)|parseInt|parseFloat)$/.test(expr.expression.getText())
  ) {
    return expr.arguments.length > 0 && expr.arguments.some((argument) => readFromRow(argument, context, depth + 1));
  }
  return false;
};

const floorsAtWhatSettled = (site: Site, context: Context): boolean => {
  const node = site.judgement.node;
  if (!node || !ts.isCallExpression(node)) return false;
  if (!/(^|\.)Math\.max$/.test(node.expression.getText())) return false;
  if (node.arguments.length < 2) return false;
  // The lowered expression itself is not the floor; every other argument has to be provably read
  // from the row. `Math.max(0, a - b)`, `Math.max(a - b, 0)`, `Math.max(a - b, (0))` and
  // `Math.max(a - b, Number("0"))` therefore red, and so does a `floor` parameter this scan
  // cannot trace - which is the point of inverting the default.
  return node.arguments
    .filter((argument) => !ts.isBinaryExpression(argument))
    .some((argument) => readFromRow(argument, context));
};

const loweringWrites = () => sites().filter((site) => site.judgement.lowering);
const unfollowedWrites = () => sites().filter((site) => !site.judgement.lowering && site.judgement.why);

describe("every lowering write of refundedMinor this scan can see compares the status and is floored", () => {
  it("finds the lowering writes that exist, so a broken scan cannot pass silently", () => {
    const lowering = loweringWrites();
    // The five sites that exist at this tree, by file and line: the shared release, three in the
    // case decision, and the abandoned-refund arm of the chargeback close. A site that stops
    // being seen reds here by name, rather than leaving the rules below vacuously true. A sixth
    // site in a shape the scan does not know will not appear, and the header says which shapes
    // those are.
    // Named by the function each write sits in, not by its line: a line moves with any edit
    // above it, and this check went red on an unrelated sixteen-line comment once. A function
    // name moves only when the code moves, which is when this list should be read again.
    // Anchored on the function the write sits in plus the expression it computes, both of which
    // move only when the code moves. Two writes in one function are told apart by their floor.
    const anchor = (site: Site) =>
      `${site.file}:${site.scope} | ${site.judgement.expr.replace(/\s+/g, " ").trim()}`;
    expect(lowering.map(anchor).sort()).toEqual(
      [
        "apps/order-service/src/controllers/order/reconciliation.ts:closeLostChargeback | order.refundSettledMinor === null || order.refundSettledMinor === undefined ? null : Math.max(0, Math.round(Number(order.refundSettledMinor)))",
        "apps/order-service/src/utils/case-decision.ts:decideCase | releaseMinor > 0 ? Math.max(reserved - releaseMinor, movedMinor) : reserved",
        "apps/order-service/src/utils/case-decision.ts:settleManualRefund | Math.max(reserved - release, movedMinor)",
        "apps/order-service/src/utils/case-decision.ts:settleManualRefund | Math.max(reserved - settledSinceDecisionMinor, markerAfterMinor)",
        "apps/order-service/src/utils/order-refund-record.ts:releaseRefundedMinor | Math.max(recorded - input.amountMinor, movedMinor)",
      ].sort(),
    );
    expect(lowering.map((site) => site.file)).toEqual(
      expect.arrayContaining([
        "apps/order-service/src/utils/order-refund-record.ts",
        "apps/order-service/src/utils/case-decision.ts",
        "apps/order-service/src/controllers/order/reconciliation.ts",
      ]),
    );
  });

  it("resolves a payload name inside the function that declares it, not the last one in the file", () => {
    // The reviewer's shape: two functions that both call their payload `data`, the first unsafe
    // and the second correct. A file-wide map keyed on the name let the second win for both, so
    // the unsafe write was judged against the other function's Math.max and the floor case
    // passed. The third function floors with a literal that has a name, which is not a row read.
    const fixture = `
      const first = async (tx: any) => {
        const data = { refundedMinor: recorded - amount };
        await tx.orders.updateMany({ where: { id: "a" }, data });
      };
      const second = async (tx: any, order: any) => {
        const movedMinor = Math.round(Number(order.refundSettledMinor ?? 0));
        const data = { refundedMinor: Math.max(recorded - amount, movedMinor) };
        await tx.orders.updateMany({ where: { id: "b" }, data });
      };
      const destructured = async (input: any) => {
        const { refundSettledMinor } = input;
        const data = { refundedMinor: Math.max(paidMinor - refundedMinor, refundSettledMinor) };
        await input.tx.orders.updateMany({ where: { id: "d" }, data });
      };
      const third = async (tx: any) => {
        const zero = 0;
        const data = { refundedMinor: Math.max(recorded - amount, zero) };
        await tx.orders.updateMany({ where: { id: "c" }, data });
      };
    `;
    const source = ts.createSourceFile("fixture.ts", fixture, ts.ScriptTarget.Latest, true);
    const found = sitesInFile(join(ROOT, "apps", "fixture.ts"), source).filter((site) => site.judgement.lowering);
    expect(found).toHaveLength(4);
    expect(new Set(found.map((site) => site.line)).size).toBe(4);
    // Unfloored, floored by a name bound to a read, floored by a destructured name (which is a
    // property read of what it was destructured from), unfloored by a named literal.
    expect(found.map((site) => floorsAtWhatSettled(site, site.context))).toEqual([false, true, true, false]);
  });

  it("can judge every lowering site it found", () => {
    const unjudged = loweringWrites()
      .filter((site) => site.judgement.why)
      .map((site) => `${site.file}:${site.line} ${site.judgement.why}`);
    expect(unjudged).toEqual([]);
  });

  it("lists the writes it cannot follow, so a silent miss has to be looked at", () => {
    // A call to a function declared outside the file cannot be followed, and a write through one
    // is read as a raiser. That is a miss by construction, so it is named here rather than left
    // to the canary, which only counts sites the walk already found. The one at this tree is a
    // conditional whose arm names a figure declared outside the file; the two
    // `orderTotalMinor(order.total)` writes in orders.ts are the same class and are filed as
    // their own row.
    const unfollowed = unfollowedWrites().map((site) => `${site.judgement.expr}`);
    expect(unfollowed.sort()).toEqual([
      // The two `orderTotalMinor(order.total)` writes in orders.ts are gone from this list as of
      // the committed-figure cut: each arm names its figure once and writes that name. The two
      // names themselves are here, because a name declared outside the walk is exactly what this
      // list is for - the figure is still the total's minor value, and the arms that read it are
      // pinned by their own cases.
      'cash && price.kind === "cap" && Number.isFinite(orderTotalMinor(order.total))\n        ? orderTotalMinor(order.total)\n        : null',
      // The chokepoint's own write (row todo-01M9N4858JC8RCX6FQHYF6F3HG, PR 1). The figure it
      // writes is a name it resolved from its caller and judged against the row it read - below
      // the money that moved, or below the row's own without a matching floor - and it refuses
      // before the write. A scan cannot price that, which is why the check moved to the write
      // rather than staying here; the next cut routes the eleven sites through it, and this list
      // then names writes that bypass the chokepoint rather than expressions it cannot read.
      'price.kind === "cap" && isSendableRefundMinor(totalMinor) ? totalMinor : null',
      "requestedRaw === null ? null : Math.round(requestedRaw)",
      "unset ? committedMinor : { increment: committedMinor }",
    ]);
  });

  it("compares the status column to something in the where of every one of them", () => {
    const missing = loweringWrites()
      .filter((site) => !pinsReservationStatus(site))
      .map((site) => `${site.file}:${site.line} writes refundedMinor in a call whose where does not compare refundStatus to anything`);
    expect(missing).toEqual([]);
  });

  it("floors every one of them at what actually settled", () => {
    const missing = loweringWrites()
      .filter((site) => !floorsAtWhatSettled(site, site.context))
      .map((site) => `${site.file}:${site.line} computes the new figure without a floor at what settled (${site.judgement.expr})`);
    expect(missing).toEqual([]);
  });
});
