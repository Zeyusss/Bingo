// A money-path input field can be declared, populated by every call site, and read by nothing, and the
// compiler cannot see it. Removing a field is safe - a reader of a field that is gone is a compile
// error - but the opposite case is free of any signal: a caller believes it changed something when it
// did not. #1988 removed `amountRefundedMinor` from `raiseRefundedMinorToTotal`'s input, a field both
// call sites filled and nothing had read since #1947 removed the identity it fed. Nothing would have
// failed if it had stayed for another year.
//
// This walk finds that shape: a parameter whose type is an inline object literal, and a property of it
// that the declaring function never reads.
//
// Three limits, and each is a decision rather than an omission.
//
// A read is a read however it is written. `input.field`, `input["field"]`, `(input as any).field`,
// `input!.field`, a destructure of the whole input, a spread of it, or the input handed whole to a call
// all count as reading every property they touch or could touch. The wrappers matter: `(input as any)`
// is how this tree reads a loosely typed input in several places, so a walk that did not unwrap a
// parenthesis, an `as` assertion or a non-null assertion would red on correct code - and a check that
// reds on correct code teaches people to ignore it.
//
// What the walk cannot follow is a refusal, never a pass. Handing the input to a function whose body is
// elsewhere means this walk cannot say whether a property is read, and a check that silently passes what
// it cannot classify reports green over the thing it exists to find. So does a rest element in a
// destructure: `const { ...rest } = input` reads every property, and the walk says it could not follow
// rather than inventing a property named "rest".
//
// The first cut reads readers inside the function that declares the input, and nothing else. "Or in its
// callees" is what would have caught the #1988 case fully and it is also what makes the walk expensive;
// a first cut that claimed it would be the same defect this exists to find, one level up. The callee
// surface is unread and this comment is where that is said.
const ts = require("typescript");

const propertyName = (node) => {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
};

/** Strip the wrappers that hide an identifier: parentheses, `as`, `satisfies`, `<T>` and `!`. */
const unwrap = (node) => {
  let current = node;
  for (;;) {
    if (!current) return current;
    if (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current)) {
      current = current.expression;
      continue;
    }
    if (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current)) {
      current = current.expression;
      continue;
    }
    return current;
  }
};

/** A key written as a literal. A variable key names no property the walk can know. */
const literalName = (node) => {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return node.text;
  return null;
};

const isInput = (node, name) => {
  const bare = unwrap(node);
  return !!bare && ts.isIdentifier(bare) && bare.text === name;
};

/** The name a person would use for the function that declares the input. */
const functionName = (fn) => {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const parent = fn.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent)) return propertyName(parent.name) || "anonymous";
  return "anonymous";
};

/**
 * The properties of one inline input type that the declaring function never reads.
 *
 * Returns `{ unread, unclassified, parametersSeen }` for one source text. `unread` names properties
 * with no read; `unclassified` names parameters the walk could not follow, which the caller must treat
 * as a refusal; `parametersSeen` is how many inline-object parameters the walk examined, so a caller can
 * tell a clean tree from a walk that measured nothing.
 */
const scanSource = (fileName, text) => {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const unread = [];
  const unclassified = [];
  let parametersSeen = 0;

  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const scanFunction = (fn) => {
    for (const param of fn.parameters || []) {
      // A destructured parameter reads every property by construction: the pattern names them.
      if (!ts.isIdentifier(param.name)) continue;
      const type = param.type;
      if (!type || !ts.isTypeLiteralNode(type)) continue;
      const declared = type.members
        .filter((member) => ts.isPropertySignature(member) && member.name)
        .map((member) => propertyName(member.name))
        .filter(Boolean);
      if (declared.length === 0) continue;
      parametersSeen += 1;
      const name = param.name.text;
      const body = fn.body;
      if (!body) continue;

      const read = new Set();
      let opaque = false;
      const walk = (node) => {
        if (ts.isPropertyAccessExpression(node) && isInput(node.expression, name)) {
          read.add(node.name.text);
        } else if (ts.isElementAccessExpression(node) && isInput(node.expression, name)) {
          const key = literalName(unwrap(node.argumentExpression));
          if (key) read.add(key);
          else opaque = true;
        } else if (ts.isVariableDeclaration(node) && isInput(node.initializer, name)) {
          if (ts.isObjectBindingPattern(node.name)) {
            for (const element of node.name.elements) {
              // A rest element reads every property; it is not a property of its own.
              if (element.dotDotDotToken || ts.isSpreadAssignment(element) || ts.isSpreadElement(element)) {
                opaque = true;
                continue;
              }
              const key = propertyName(element.propertyName) || propertyName(element.name);
              if (key) read.add(key);
              else opaque = true;
            }
          } else {
            // `const whole = input` hands the input on under another name; follow it no further.
            opaque = true;
          }
        } else if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) {
          if (isInput(node.expression, name)) opaque = true;
        } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          for (const argument of node.arguments || []) {
            if (isInput(argument, name)) opaque = true;
            if (ts.isSpreadElement(argument) && isInput(argument.expression, name)) opaque = true;
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(body);

      if (opaque) {
        unclassified.push({
          file: fileName,
          fn: functionName(fn),
          parameter: name,
          line: lineOf(param),
          why: "spread, destructured whole, or passed whole to a call",
        });
        continue;
      }
      const missing = declared.filter((property) => !read.has(property));
      if (missing.length > 0) {
        unread.push({ file: fileName, fn: functionName(fn), parameter: name, properties: missing, line: lineOf(param) });
      }
    }
  };

  const visit = (node) => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)
    ) {
      scanFunction(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { unread, unclassified, parametersSeen };
};

/**
 * The identity of an allow-list entry.
 *
 * Not the line: an inserted line above a declared site would silently un-declare it, and a line-keyed
 * allow list is a defect this tree already carries on the csrf list - adding a second instance of a
 * known defect is worse than the work of not doing it. The key is the file, the enclosing function, the
 * parameter, and the properties or the reason the walk could not follow it; the entry also carries a
 * count of what it covers, and that count is compared with what the walk found. The count is a literal
 * written into the allow file, so an entry edited to cover an extra property refuses until its count says
 * so - which is the half a key alone cannot check, because an edit to the entry's own properties changes
 * nothing the walk sees.
 */
const entryKey = (entry) =>
  [
    entry.file,
    entry.fn,
    entry.parameter,
    Array.isArray(entry.properties) ? [...entry.properties].sort().join("+") : "",
    entry.why || "",
  ].join("|");

/** The entry of one kind whose key covers a finding, by key rather than by line. */
const entryForKey = (allow, kind, finding) => (allow[kind] || []).find((entry) => entryKey(entry) === entryKey(finding));

/** How many things a finding covers: the properties it names, or one refusal. */
const coveredBy = (finding) => (Array.isArray(finding.properties) ? finding.properties.length : 1);

/**
 * The entry that declares a finding, or null.
 *
 * A key alone does not declare it: the entry also has to carry the count the walk found. A count that is
 * declared and never compared is the defect this whole row is about, one level up - so a second property
 * sliding into an already-declared parameter is a refusal here, not a silent pass.
 */
const declaredFor = (allow, kind, finding) => {
  const entry = entryForKey(allow, kind, finding);
  if (!entry) return null;
  return Number(entry.count) === coveredBy(finding) ? entry : null;
};

/** The entry whose key matches but whose count does not: the drift a key alone would let through. */
const driftedFor = (allow, kind, finding) => {
  const entry = entryForKey(allow, kind, finding);
  if (!entry) return null;
  return Number(entry.count) === coveredBy(finding) ? null : entry;
};

module.exports = { scanSource, entryKey, declaredFor, driftedFor, coveredBy };
