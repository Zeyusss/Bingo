// The registry is opt-in, so this makes it opt-out.
//
// tests/unit/optional-column-filters.spec.ts covers the builders someone remembered to import:
// 57 of the 69 exported `*Where` builders when this was written, with twelve left over. Nothing
// failed when a new builder was added and nobody wrote a case, which is the shape of every
// census gap in this tree - a check whose population is the list somebody maintained rather than
// the list the tree actually has.
//
// The measurement that produced this file is worth keeping in view, because it is the same failure
// one level up: a lane reported "0 unregistered builders" after covering nine, when the tree held
// twelve more. It had answered a slightly different question - "did the builders I just wrote close
// the set I was looking at" - and the number read as the other one. This spec asks the tree.
//
// What it does: enumerates the builders the tree exports, enumerates the names the spec mentions
// in code - not in an import, a comment or a string literal, so a title cannot stand in for a
// case - and fails on a builder that is in neither the spec nor the debt list below. It is a set comparison on purpose. A per-builder case count would need an
// exemption for every shape that is not a row assertion, and an exemption list is how a gate stops
// being a gate.
const fs = require("node:fs");
const path = require("node:path");
const { stripComments, stripCommentsAndStrings } = require("../../scripts/lib/strip-comments");

const ROOT = path.join(__dirname, "../..");
const SOURCE_ROOTS = ["apps", "packages", "scripts"];
const SPEC = path.join(ROOT, "tests/unit/optional-column-filters.spec.ts");

// The builders the spec does not cover yet. This list is the debt, not a permission: a name here
// has no case, and the only way off it is a case. It is also checked in both directions, so a name
// that gains a case without being removed here fails, and a name that stops existing fails too.
const UNCOVERED = [
  "answeredCaseWhere",
  "awaitingShipmentCardWhere",
  "disputeStampWhere",
  "escalationClaimWhere",
  "freezePageWhere",
  "markedOrderWhere",
  "missingFreezeWhere",
  "notYetReleasedWhere",
  "pairConversationWhere",
  "staleFreezeWhere",
  "pendingRefundSweepWhere",
  "unresolvedIntentAgeWhere",
];

const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

const sourceFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (["node_modules", "dist", ".next", "coverage"].includes(entry.name)) continue;
        walk(next);
      } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push(next);
      }
    }
  };
  for (const root of SOURCE_ROOTS) walk(path.join(ROOT, root));
  return out.sort();
};

// The builders a source file exports, and the ones this enumeration cannot see.
//
// `export const xWhere` is the only shape in the tree today. A builder written as
// `export function xWhere` would drop out of the set silently and the gate would stay green over a
// builder nobody covers, so the other shape is collected and failed on rather than ignored.
const buildersIn = (text: string) => {
  const clean = stripComments(text);
  const consts = [...clean.matchAll(/export const (\w+Where)\b/g)].map((match) => match[1]);
  const functions = [...clean.matchAll(/export (?:async )?function (\w+Where)\b/g)].map((match) => match[1]);
  return { consts, functions };
};

// The builder names a spec mentions in code: not in an import, not in a comment, not in a string.
//
// All three exclusions are load-bearing and each has a case below. A name that appears only in an
// import is a builder the spec imported and never asserted; a name in a comment is prose; and a
// name inside a string is usually a test title - `describe("topShopWhere ...")` names the builder,
// asserts nothing, and is cheaper to write than a case. A title is a string literal, so the
// strings are blanked before the names are read.
const namedIn = (text: string): Set<string> => {
  const withoutImports = stripComments(text).replace(/^[ \t]*import[\s\S]*?from\s+["'][^"']+["'];?/gm, "");
  return new Set([...stripCommentsAndStrings(withoutImports).matchAll(/\b(\w+Where)\b/g)].map((match) => match[1]));
};

const tree = () => {
  const consts = new Map<string, string>();
  const invisible: Array<{ name: string; file: string }> = [];
  for (const file of sourceFiles()) {
    const { consts: names, functions } = buildersIn(fs.readFileSync(file, "utf8"));
    for (const name of names) consts.set(name, relative(file));
    for (const name of functions) invisible.push({ name, file: relative(file) });
  }
  return { consts, invisible };
};

// Walked once: three cases ask the same tree, and a walk per case is three reads of two thousand
// files for one answer.
const TREE = tree();
const NAMED = namedIn(fs.readFileSync(SPEC, "utf8"));

describe("the optional-column builder registry", () => {
  it("sees every builder shape in the tree, and fails on one it cannot see", () => {
    const { consts, invisible } = TREE;

    // A builder written as `export function` is outside the enumeration, so it is reported here
    // rather than silently missing from the set.
    expect(invisible).toEqual([]);
    // A floor, so an enumeration that read nothing cannot pass by finding nothing.
    expect(consts.size).toBeGreaterThanOrEqual(60);
  });

  it("does not count a builder named in a test title", () => {
    // The cheapest way to claim coverage is a string: a title that names the builder and asserts
    // nothing. It is not a case, and a gate that counted it would be reporting the shape it exists
    // to catch - a name in the file rather than a fact about the builder.
    const titled = namedIn('describe("topShopWhere is covered", () => { it("runs", () => {}); });');
    expect(titled.has("topShopWhere")).toBe(false);

    // And the same name in code is counted, so the exclusion cannot be "nothing is covered".
    const used = namedIn(
      'describe("the strip", () => { it("pins it", () => { expect(topShopWhere(["s1"]).id).toEqual({ in: ["s1"] }); }); });',
    );
    expect(used.has("topShopWhere")).toBe(true);
  });

  it("fails a builder that is neither covered nor on the debt list", () => {
    const { consts } = TREE;

    const missing = [...consts.keys()].filter((name) => !NAMED.has(name) && !UNCOVERED.includes(name)).sort();

    expect(missing).toEqual([]);
  });

  it("keeps the debt list honest in both directions", () => {
    const { consts } = TREE;

    // A name that gained a case is no longer debt, and leaving it here would hide the next gap.
    expect(UNCOVERED.filter((name) => NAMED.has(name))).toEqual([]);
    // A name that no longer exists is a stale entry, and a list nobody re-reads is how it rots.
    expect(UNCOVERED.filter((name) => !consts.has(name))).toEqual([]);
  });

  it("does not count a name that appears only in a comment", () => {
    const text = [
      'import { someWhere } from "./somewhere";',
      "",
      "// A note about otherWhere, which has no case.",
      "it(\"does something else\", () => {",
      "  expect(someWhere()).toEqual({});",
      "});",
    ].join("\n");

    expect([...namedIn(text)]).toEqual(["someWhere"]);
  });

  it("does not count a name that appears only in an import", () => {
    const text = ['import { importedWhere } from "./somewhere";', 'it("x", () => { expect(1).toBe(1); });'].join("\n");

    expect([...namedIn(text)]).toEqual([]);
  });

  it("reports a builder written as a function, which the enumeration would otherwise miss", () => {
    const text = [
      "export const constWhere = () => ({});",
      "export function functionWhere() { return {}; }",
      "export async function asyncWhere() { return {}; }",
    ].join("\n");

    expect(buildersIn(text)).toEqual({
      consts: ["constWhere"],
      functions: ["functionWhere", "asyncWhere"],
    });
  });
});
