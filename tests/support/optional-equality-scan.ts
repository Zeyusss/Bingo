// Finds a bare equality on an optional field in a Prisma `where`.
//
// On Mongo a field that was never written is absent, not null, and Prisma 6
// does not match a literal (`null`, `false`, a string, `{ not: true }`) against
// an absent field. A filter on an optional column therefore has to go through
// unset() / notDeletedOptional (packages/libs/mongo/unset.ts). A literal there
// does not throw: it matches fewer rows than it should, and the feature
// silently does less than it says.
//
// The scan reads the schema for which fields are optional (`Type?`), parses a
// source file with the TypeScript parser, and reports each property of a
// `<x>.<model>.<method>({ where })` call, at the top of the where or inside its
// AND / OR / NOT arms, whose key is an optional field of that model and whose
// value is a literal, a negated literal, or an equals. A spread, a call
// (`unset("f")`) or an identifier is not a literal and passes.
import fs from "fs";
import ts from "typescript";

export type Finding = { model: string; field: string; line: number; text: string };

const METHODS = new Set([
  "findMany", "findFirst", "findFirstOrThrow", "count", "updateMany",
  "deleteMany", "groupBy", "aggregate", "update", "delete", "upsert",
]);

export const optionalFieldsByModel = (schemaPath: string): Map<string, Set<string>> => {
  const out = new Map<string, Set<string>>();
  let model: string | null = null;
  for (const raw of fs.readFileSync(schemaPath, "utf8").split("\n")) {
    const line = raw.trim();
    const open = /^model\s+(\w+)\s*\{/.exec(line);
    if (open) { model = open[1]; out.set(model, new Set()); continue; }
    if (line === "}") { model = null; continue; }
    if (!model || !line || line.startsWith("//") || line.startsWith("@@")) continue;
    const field = /^(\w+)\s+([A-Za-z_]\w*)(\[\])?(\?)?/.exec(line);
    const fields = out.get(model);
    if (field && field[4] === "?" && fields) fields.add(field[1]);
  }
  return out;
};

const isLiteral = (node: ts.Expression): boolean =>
  ts.isStringLiteralLike(node) ||
  ts.isNumericLiteral(node) ||
  node.kind === ts.SyntaxKind.TrueKeyword ||
  node.kind === ts.SyntaxKind.FalseKeyword ||
  node.kind === ts.SyntaxKind.NullKeyword ||
  (ts.isPrefixUnaryExpression(node) && isLiteral(node.operand as ts.Expression));

// The filters that are WRONG for an absent field, because the row they were
// meant to include has no value to compare:
//   null, equals: null     "has no value" misses an absent field
//   false                  a Boolean? that defaults to false is absent on old rows
//   { not: <anything but null> }, notIn   "is not X" misses an absent field
// A filter for a PRESENT value (a string, a number, true, { not: null }) is
// correct on an absent field, because the absent row should not match, so it is
// not flagged.
const isNullLiteral = (node: ts.Expression) => node.kind === ts.SyntaxKind.NullKeyword;
const isFalseLiteral = (node: ts.Expression) => node.kind === ts.SyntaxKind.FalseKeyword;

const isBareEquality = (value: ts.Expression): boolean => {
  if (isNullLiteral(value) || isFalseLiteral(value)) return true;
  if (!ts.isObjectLiteralExpression(value)) return false;
  return value.properties.some((p) => {
    if (!ts.isPropertyAssignment(p)) return false;
    const key = p.name.getText();
    if (key === "equals") return isNullLiteral(p.initializer) || isFalseLiteral(p.initializer);
    // A `not` on an optional field misses every row where the field is absent, whatever the
    // operand is: a literal, an identifier, a member access. It used to be flagged only when
    // the operand was a literal, so `{ not: disputeId }` - the shape that stranded a refund on
    // row 1636 - was invisible to a guard that would have caught `{ not: "refunded" }` one line
    // away. `not: null` is the one form that is right here, because it asks for the field to be
    // present, so it stays exempt.
    if (key === "not") return !isNullLiteral(p.initializer);
    if (key === "notIn") return true;
    return false;
  });
};

// `{ field: null }` is the right half of unset() when its OR also carries
// `{ field: { isSet: false } }`; a hand-written pair is not a bare equality.
const pairedWithIsSet = (arms: ts.Expression[], field: string): boolean =>
  arms.some((arm) => {
    if (!ts.isObjectLiteralExpression(arm)) return false;
    return arm.properties.some((p) => {
      if (!ts.isPropertyAssignment(p) || p.name.getText().replace(/^["']|["']$/g, "") !== field) return false;
      const v = p.initializer;
      return (
        ts.isObjectLiteralExpression(v) &&
        v.properties.some((q) => ts.isPropertyAssignment(q) && q.name.getText() === "isSet")
      );
    });
  });

export const findBareEqualities = (
  source: string,
  optional: Map<string, Set<string>>,
  fileName = "file.ts",
): Finding[] => {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const findings: Finding[] = [];

  // A where is often a named object (`where: whereClause`). Follow a local
  // const to its literal so those are inspected too; a value that is imported,
  // built by a call, or assembled conditionally is out of reach of a static
  // scan and is not reported.
  const locals = new Map<string, ts.Expression>();
  const collectLocals = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      locals.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collectLocals);
  };
  collectLocals(sf);

  const resolve = (expr: ts.Expression, depth = 0): ts.Expression => {
    if (depth > 4 || !ts.isIdentifier(expr)) return expr;
    const init = locals.get(expr.text);
    return init ? resolve(init, depth + 1) : expr;
  };

  const checkWhere = (whereExpr: ts.Expression, model: string, siblings: ts.Expression[] = []) => {
    const where = resolve(whereExpr);
    if (!ts.isObjectLiteralExpression(where)) return;
    const fields = optional.get(model);
    if (!fields) return;
    for (const prop of where.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = prop.name.getText().replace(/^["']|["']$/g, "");
      if (key === "AND" || key === "OR" || key === "NOT") {
        const v = prop.initializer;
        const arms = ts.isArrayLiteralExpression(v) ? [...v.elements] : [v];
        arms.forEach((arm) => checkWhere(arm as ts.Expression, model, key === "OR" ? (arms as ts.Expression[]) : []));
        continue;
      }
      if (fields.has(key) && isBareEquality(prop.initializer) && !pairedWithIsSet(siblings, key)) {
        findings.push({
          model,
          field: key,
          line: sf.getLineAndCharacterOfPosition(prop.getStart()).line + 1,
          text: prop.getText(),
        });
      }
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const target = node.expression.expression;
      if (METHODS.has(method) && ts.isPropertyAccessExpression(target)) {
        const model = target.name.text;
        const arg = node.arguments[0];
        if (optional.has(model) && arg && ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (ts.isPropertyAssignment(prop) && prop.name.getText() === "where") {
              checkWhere(prop.initializer, model);
            } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.getText() === "where") {
              // `{ where }`: the value is the const of that name.
              checkWhere(prop.name, model);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return findings;
};
