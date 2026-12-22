// A top-level `OR` in a where object replaces the `OR` a spread brought with it.
//
// Found on 21 Dec while widening the reconciliation settle's marking write: `sameNumberAsRead`
// answers an absent marker by contributing its own `OR` key, so a second top-level `OR` beside that
// spread does not join it - it replaces it - and the compare-and-set disappears on exactly the fresh
// rows a first write creates. A row another writer had moved to `refunded` took the write.
//
// The shape, so this cannot drift into a file list: a where object that spreads something AND
// carries a top-level `OR` in the same object. Two verdicts are possible per site - move the `OR`
// into the `AND` list, or say why that site is safe - and the safe ones are safe for one reason: the
// spread cannot carry an `OR`, so there is nothing to replace.
//
// The sweep at c86f7cdb found two matches and no dangerous one: `verifications.ts` spreads
// `queueExists` (`{ isBlocked, isDeleted }`, no OR) and `order-notifications.job.ts` spreads `due`
// (`stillOwed(now)`, whose `OR`s sit inside its own `AND` array, not at its top level). Both are
// safe on the absent-marker case as well as the populated one, because neither helper contributes a
// top-level `OR` in either case - which is the question the row asks and the reason this guard
// exists rather than a list.
//
// The capability check is deliberately conservative: a spread whose resolved definition mentions an
// `OR` anywhere is treated as able to carry one. A false positive here is a red a person explains;
// a false negative is a lost compare-and-set.
import fs from "fs";
import path from "path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "../..");
const SKIP = new Set(["node_modules", ".next", "dist"]);

const sources = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) out.push(full);
    }
  };
  for (const root of ["apps", "packages"]) walk(path.join(ROOT, root));
  return out;
};

type Site = { file: string; line: number; spread: string; carriesOr: boolean };

/** Every where-shaped object literal that spreads and also carries a top-level `OR`. Parsed once. */
let cache: Site[] | null = null;
const sites = (): Site[] => {
  if (cache) return cache;
  const files = sources();
  // name -> the text of its definition, for a one-hop capability check across files
  const definitions = new Map<string, string>();
  const parsed = files.map((file) => {
    const text = fs.readFileSync(file, "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const collect = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        definitions.set(node.name.text, node.initializer.getText(source));
      }
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        definitions.set(node.name.text, node.body.getText(source));
      }
      ts.forEachChild(node, collect);
    };
    collect(source);
    return { file, source };
  });

  const found: Site[] = [];
  for (const { file, source } of parsed) {
    const visit = (node: ts.Node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const parent = node.parent;
        const key = ts.isPropertyAssignment(parent)
          ? parent.name.getText(source)
          : ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)
            ? parent.name.text
            : null;
        const whereShaped = key === "where" || (!!key && /where$/i.test(key));
        if (whereShaped) {
          const spreads = node.properties.filter((p): p is ts.SpreadAssignment => ts.isSpreadAssignment(p));
          const hasOr = node.properties.some(
            (p) => ts.isPropertyAssignment(p) && p.name.getText(source) === "OR",
          );
          if (spreads.length && hasOr) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            for (const spread of spreads) {
              const text = spread.expression.getText(source);
              const name = text.match(/^([A-Za-z_$][\w$]*)\s*\(/)?.[1] ?? text.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
              const definition = name ? definitions.get(name) : undefined;
              found.push({
                file: path.relative(ROOT, file),
                line: line + 1,
                spread: text.replace(/\s+/g, " "),
                // Unknown resolution counts as capable: see the header.
                carriesOr: definition === undefined ? true : /(^|[^A-Za-z_$])OR:/.test(definition),
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  cache = found;
  return found;
};

describe("a where that spreads a helper and adds a top-level OR", () => {
  it("never lets the spread's own OR be replaced", () => {
    const dangerous = sites()
      .filter((s) => s.carriesOr)
      .map((s) => `${s.file}:${s.line} spreads ${s.spread}, which can carry its own OR`);
    expect(dangerous).toEqual([]);
  });

  it("read a real tree, so a matcher that stopped matching cannot pass", () => {
    // The census-that-stops-counting failure: if the key filter or the object walk changes shape,
    // the case above compares two empty lists and passes. These floors are the population.
    const all = sites();
    expect(sources().length).toBeGreaterThan(500);
    // Two sites spread and carry a top-level OR at c86f7cdb, both safe. A floor of one means the
    // matcher still finds the shape at all; the exact count is deliberately not pinned, because a
    // third safe site is not a defect.
    expect(all.length).toBeGreaterThanOrEqual(1);
  });
});
