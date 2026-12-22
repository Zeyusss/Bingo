// A top-level `OR` beside a spread that brings its own `OR` replaces it, and that is a lost
// compare-and-set.
//
// Found on 21 Dec while widening the reconciliation settle's marking write: `sameNumberAsRead`
// answers an absent marker by contributing its own `OR` key, so a second top-level `OR` beside that
// spread does not join it - it replaces it - and the compare-and-set disappears on exactly the fresh
// rows a first write creates. A row another writer had moved to `refunded` took the write.
//
// The shape, so this cannot drift into a file list: an object literal that spreads something AND
// carries a top-level `OR` in the same object, where the spread can carry an `OR` of its own. The
// risk is entirely in what the spread brings, not in where the object sits - an earlier version of
// this guard filtered on the object being a `where`, and that let `const f = { ...notOptional, OR }`
// through while flagging the identical thing one key away.
//
// The sweep at c86f7cdb found two matches and no dangerous one: `verifications.ts` spreads
// `queueExists` (`{ isBlocked, isDeleted }`, no OR) and `order-notifications.job.ts` spreads `due`
// (`stillOwed(now)`, whose `OR`s sit inside its own `AND` array, not at its top level). Both are
// safe on the absent-marker case as well as the populated one, because neither helper contributes a
// top-level `OR` in either case - which is the question the row asks, and the reason this guard
// exists rather than a list.
//
// Resolution rules, and each one is a hole that was closed rather than a preference:
//   - an inline spread is read as its own definition - an object literal is itself, a conditional is
//     both of its branches - so `(id ? { id } : {})` needs no name to resolve;
//   - a name resolves against ITS OWN FILE first and then across files, because keying definitions
//     by bare name let the last file parsed win, and calling a dangerous site safe is the one
//     failure direction a guard against a lost compare-and-set cannot have;
//   - a name that resolves to nothing, or to two different definitions, counts as capable: a false
//     positive is a red a person explains.
//
// Limits, stated rather than fixed: a where built by a call (`where: buildWhere()`) is invisible
// here, because the object literal never appears; and the capability test reads `OR:` anywhere in a
// definition, including inside a comment or a string, which fails safe but will one day red on a
// helper whose comment says what it does not do.
import fs from "fs";
import path from "path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "../..");
const SKIP = new Set(["node_modules", ".next", "dist"]);

type Input = { file: string; text: string };
type Site = { file: string; line: number; spread: string; carriesOr: boolean };

const carriesTopLevelOr = (text: string) => /(^|[^A-Za-z_$])OR\s*:/.test(text);

const unwrap = (node: ts.Expression): ts.Expression => {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
};

/** The text of what a spread brings, when it can be read without a name. */
const inlineDefinition = (node: ts.Expression, source: ts.SourceFile): string | null => {
  const inner = unwrap(node);
  if (ts.isObjectLiteralExpression(inner)) return inner.getText(source);
  if (ts.isConditionalExpression(inner)) {
    return [inner.whenTrue, inner.whenFalse]
      .map((branch) => inlineDefinition(branch, source))
      .filter((text): text is string => text !== null)
      .join("\n");
  }
  return null;
};

/** Every object literal that spreads something able to carry an `OR` and carries one of its own. */
const scan = (inputs: Input[]): Site[] => {
  // file -> name -> definition text, and name -> every definition text in the tree
  const byFile = new Map<string, Map<string, string>>();
  const byName = new Map<string, Set<string>>();
  const parsed = inputs.map(({ file, text }) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const own = new Map<string, string>();
    const collect = (node: ts.Node) => {
      let name: string | null = null;
      let body: string | null = null;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        name = node.name.text;
        body = node.initializer.getText(source);
      } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        name = node.name.text;
        body = node.body.getText(source);
      }
      if (name && body !== null) {
        own.set(name, body);
        if (!byName.has(name)) byName.set(name, new Set());
        byName.get(name)!.add(body);
      }
      ts.forEachChild(node, collect);
    };
    collect(source);
    byFile.set(file, own);
    return { file, source };
  });

  const capableOf = (expression: ts.Expression, file: string, source: ts.SourceFile): boolean => {
    const inline = inlineDefinition(expression, source);
    if (inline !== null) return carriesTopLevelOr(inline);
    const text = expression.getText(source);
    const name = text.match(/^([A-Za-z_$][\w$]*)\s*\(/)?.[1] ?? text.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
    if (!name) return true;
    // Own file first: a bare-name map let the last file parsed win.
    const own = byFile.get(file)?.get(name);
    if (own !== undefined) return carriesTopLevelOr(own);
    const elsewhere = byName.get(name);
    if (!elsewhere || elsewhere.size === 0) return true;
    if (elsewhere.size > 1) return true;
    return carriesTopLevelOr([...elsewhere][0]);
  };

  const found: Site[] = [];
  for (const { file, source } of parsed) {
    const visit = (node: ts.Node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const spreads = node.properties.filter((p): p is ts.SpreadAssignment => ts.isSpreadAssignment(p));
        const hasOr = node.properties.some(
          (p) => ts.isPropertyAssignment(p) && p.name.getText(source) === "OR",
        );
        if (spreads.length && hasOr) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          for (const spread of spreads) {
            found.push({
              file,
              line: line + 1,
              spread: spread.expression.getText(source).replace(/\s+/g, " "),
              carriesOr: capableOf(spread.expression, file, source),
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
};

const tree = (): Input[] => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) files.push(full);
    }
  };
  for (const root of ["apps", "packages"]) walk(path.join(ROOT, root));
  return files.map((file) => ({ file: path.relative(ROOT, file), text: fs.readFileSync(file, "utf8") }));
};

let cached: Site[] | null = null;
const sites = (): Site[] => (cached ??= scan(tree()));

const describeSite = (site: Site) => `${site.file}:${site.line} spreads ${site.spread}, which can carry its own OR`;

describe("an object literal that spreads an OR-carrying helper and adds a top-level OR", () => {
  it("never lets the spread's own OR be replaced", () => {
    expect(sites().filter((s) => s.carriesOr).map(describeSite)).toEqual([]);
  });

  it("read a real tree, so a matcher that stopped matching cannot pass", () => {
    // The census-that-stops-counting failure: if the walk or the OR test changes shape, the case
    // above compares two empty lists and passes. These floors are the population.
    expect(tree().length).toBeGreaterThan(500);
    // Two object literals spread and carry a top-level OR at c86f7cdb, both safe. A floor of one
    // means the matcher still finds the shape at all; the exact count is not pinned, because a third
    // safe site is not a defect.
    expect(sites().length).toBeGreaterThanOrEqual(1);
  });

  it("resolves a spread against its own file, not against whichever file parsed last", () => {
    // The false negative this case exists for: two files declare a helper of the same name, one of
    // them OR-free, and a spread of the OR-carrying one was resolved to the wrong definition and
    // called safe. Written as two in-memory files so the case cannot rot with the tree.
    const files: Input[] = [
      {
        file: "a/safe.ts",
        text: `const due = { status: { notIn: ["paid"] } };\nexport const whereA = { ...due, OR: [{ id: "x" }] };`,
      },
      {
        file: "b/dangerous.ts",
        text: `const due = { OR: [{ leaseUntil: { lt: new Date() } }, { leaseUntil: null }] };\nexport const whereB = { ...due, OR: [{ id: "y" }] };`,
      },
    ];
    const found = scan(files).filter((s) => s.carriesOr).map(describeSite);
    // The dangerous one is flagged, and the safe one is not - by file, in either parse order.
    expect(found).toEqual(["b/dangerous.ts:2 spreads due, which can carry its own OR"]);
    expect(scan([...files].reverse()).filter((s) => s.carriesOr).map(describeSite)).toEqual(found);
  });

  it("reads an inline spread without a name, and a conditional as both of its branches", () => {
    // The reviewer's rule: an object literal is its own definition, a conditional is both branches,
    // and only a name that resolves to nothing counts as unknown.
    const files: Input[] = [
      {
        file: "c/inline.ts",
        text: [
          `const plain = { OR: [{ id: "p" }], ...(id ? { paymentIntentId: id } : {}) };`,
          `const danger = { OR: [{ id: "q" }], ...(flag ? { OR: [{ a: 1 }] } : {}) };`,
          `const named = { OR: [{ id: "r" }], ...nothingDefinesThis };`,
        ].join("\n"),
      },
    ];
    const found = scan(files).filter((s) => s.carriesOr).map((s) => `${s.line} ${s.spread}`);
    // Line 1's conditional carries no OR, so it is clean; line 2's does; line 3 is a name that
    // resolves to nothing, which counts as capable.
    expect(found).toEqual([
      "2 (flag ? { OR: [{ a: 1 }] } : {})",
      "3 nothingDefinesThis",
    ]);
  });
});
