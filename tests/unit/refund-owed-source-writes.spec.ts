// Every write of a refund cap records where the figure came from.
//
// `orders.refundOwedSource` answers one question: did a person choose this figure, or did code price
// it? While the live writers set `refundOwedMinor` and not the source, NULL meant both "a person
// decided this before the column existed" and "a person decided this now", so a repair selecting the
// inferred rows with { not: "case" } would sweep up a person's decision and relabel it as a guess.
//
// This is a source scan rather than a list of the eight sites that write a cap today: a writer added
// in a ninth file is exactly the one a fixed list stops seeing. The vocabulary is closed here, so a
// literal invented at one site is a finding rather than a private dialect.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "../..");

/** The literals a live writer may record. The backfill's two are its own and are not written here. */
const VOCABULARY = ["person", "cap"];

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.spec\.|\.test\./.test(entry.name)) out.push(full);
  }
  return out;
};

const SOURCES = ["apps", "packages"].flatMap((top) => {
  try {
    return walk(join(ROOT, top));
  } catch {
    return [];
  }
});

// Formatted to one line first, so a cap written in block style is still seen: the same lesson
// refund-cap-base-writes.spec.ts records, where a two-line write slipped past a one-line regex.
// Comments go before that, because a sentence about the field is not a write to it.
const flat = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(/\s+/g, " ");

// A cap write is a figure, not a projection and not a clear: `refundOwedMinor: true` is a select,
// `refundOwedMinor: { from, to }` is a metadata diff, `null` is the absence of a figure, and
// `promotion.refundOwedMinor` is the settled descriptor's own field, which is null by construction.
const FIGURE = /refundOwedMinor: (?!null\b|true\b|\{|promotion\.)/g;

// A request body is not a write: the field travels to a route that writes it, and demanding a source
// there would make the guard a nuisance the next lane renames a field to escape. The same reasoning,
// and the same technique, as refund-cap-base-writes.spec.ts. So the exclusion names the calls a body
// travels through rather than the calls that write: a cap can also be written through a descriptor -
// `withRefundedMinor(where, select, () => ({ refundOwedMinor }))` builds the object in a callback and
// writes it in the helper - and a scan that only accepted `updateMany` skipped those sites and stayed
// green because it had stopped looking.
const REQUEST_CALLS = new Set(["post", "put", "patch", "del", "delete", "request", "fetch"]);

/** The nearest callee around a figure, looking outward through parens that are not calls. */
const enclosingCallFrom = (body: string, at: number): { callee: string | null; open: number } | null => {
  let depth = 0;
  for (let i = at; i >= 0; i -= 1) {
    if (body[i] === ")") depth += 1;
    else if (body[i] === "(") {
      if (depth === 0) {
        const callee = /([A-Za-z0-9_$.]+)\s*$/.exec(body.slice(0, i));
        return { callee: callee ? callee[1].split(".").pop()! : null, open: i };
      }
      depth -= 1;
    }
  }
  return null;
};

/** The call a figure travels in, if it travels in one at all. */
const travellingCall = (body: string, at: number): string | null => {
  let from = at;
  for (;;) {
    const found = enclosingCallFrom(body, from);
    if (!found) return null;
    if (found.callee) return found.callee;
    if (found.open === 0) return null;
    from = found.open - 1;
  }
};

/**
 * The cap figures one source text carries, as the window each one owns.
 *
 * This is the matcher, and it is exported so the case that asks whether the walk still sees the tree
 * can count through it rather than beside it. A second regex reading the same files would prove the
 * stamps are there and not that the walk sees them, which is the pair that lets a matcher that stopped
 * matching pass as clean.
 *
 * The window runs from the figure to the next `refundOwedMinor` or 400 characters, whichever comes
 * first: an object literal is one statement, and a window with no end would let the next site's source
 * prove this one.
 */
export function capFigureWrites(text: string): string[] {
  const body = flat(text);
  const windows: string[] = [];
  let match: RegExpExecArray | null;
  FIGURE.lastIndex = 0;
  while ((match = FIGURE.exec(body))) {
    const call = travellingCall(body, match.index);
    if (call && REQUEST_CALLS.has(call)) continue;
    const next = body.indexOf("refundOwedMinor", match.index + 1);
    const end = Math.min(next === -1 ? body.length : next, match.index + 400);
    windows.push(body.slice(match.index, end));
  }
  return windows;
}

/** Cap writes in one source text that record no source, or record one outside the vocabulary. */
export function unprovencedCapWrites(text: string): string[] {
  const findings: string[] = [];
  for (const window of capFigureWrites(text)) {
    const recorded = /refundOwedSource: "([a-z]+)"/.exec(window);
    if (!recorded) findings.push(`no source: ${window.slice(0, 90)}`);
    else if (!VOCABULARY.includes(recorded[1])) findings.push(`unknown source "${recorded[1]}": ${window.slice(0, 90)}`);
  }
  return findings;
}

const scanTree = () =>
  SOURCES.flatMap((file) => {
    const rel = relative(ROOT, file);
    return unprovencedCapWrites(readFileSync(file, "utf8")).map((finding) => `${rel}: ${finding}`);
  });

/** What the tree carries, read straight off the files, to be compared against what the matcher walks. */
const stampsIn = () =>
  SOURCES.flatMap((file) => readFileSync(file, "utf8").match(/refundOwedSource: "(?:person|cap)"/g) ?? []);

/** What the matcher walks in the tree: the only figure that proves the walk is still looking. */
const figuresWalked = () => SOURCES.flatMap((file) => capFigureWrites(readFileSync(file, "utf8")));

describe("every cap write in the tree records its source", () => {
  it("finds none unprovenced", () => {
    expect(scanTree()).toEqual([]);
  });

  it("reads a figure written inside a write call, and skips one travelling in a request body", () => {
    // The window's own fixture: without the call test the guard reds a request body, and a guard
    // that reds the wrong thing is the one that gets worked around rather than obeyed.
    expect(unprovencedCapWrites(`db.orders.updateMany({ where, data: { refundOwedMinor: owedMinor } })`)).toHaveLength(1);
    expect(unprovencedCapWrites(`post("/api/refund", { refundOwedMinor: owedMinor }, { quiet: true })`)).toEqual([]);
  });

  it("walks at least as many figures as the tree carries stamps, counted through the matcher", () => {
    // The other half of a source scan, and it has to be counted through the matcher: a second regex
    // over the same files would prove the stamps are still written and say nothing about whether the
    // walk sees them. A matcher that returns early leaves "finds none unprovenced" green - nothing was
    // found because nothing was looked for - and this case is the one that goes red instead.
    const walked = figuresWalked();
    const stamped = stampsIn();

    expect(stamped.length).toBeGreaterThanOrEqual(10);
    expect(walked.length).toBeGreaterThanOrEqual(stamped.length);
    // And the split is still what the cut says it is: three figures a person chose, five or more priced
    // by code. This half reads the files directly on purpose - it is about the tree, not the walk.
    expect(stamped.filter((s) => s.includes("person")).length).toBeGreaterThanOrEqual(3);
    expect(stamped.filter((s) => s.includes("cap")).length).toBeGreaterThanOrEqual(5);
  });
});

describe("a cap written without a source is a finding", () => {
  it("the figure alone", () => {
    expect(unprovencedCapWrites(`db.orders.updateMany({ where, data: { refundOwedMinor: owedMinor, refundSettledBaseMinor: base } })`)).toHaveLength(1);
  });

  it("a source that is not in the vocabulary", () => {
    const findings = unprovencedCapWrites(`db.orders.updateMany({ where, data: { refundOwedMinor: owedMinor, refundOwedSource: "guess" } })`);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('unknown source "guess"');
  });

  it("a block-style write, which is the formatting that hid a site from the base scan", () => {
    const source = `db.orders.updateMany({\n  where,\n  data: {\n    refundOwedMinor: Math.max(\n      0,\n      total - refunded\n    ),\n    refundSettledBaseMinor: base,\n  },\n});`;

    expect(unprovencedCapWrites(source)).toHaveLength(1);
  });
});

describe("the writes that are not cap figures are not findings", () => {
  it("a clear", () => {
    expect(unprovencedCapWrites(`db.orders.updateMany({ where, data: { refundOwedMinor: null, refundSettledBaseMinor: null } })`)).toEqual([]);
  });

  it("a projection", () => {
    expect(unprovencedCapWrites(`db.orders.findMany({ select: { refundOwedMinor: true } })`)).toEqual([]);
  });

  it("a metadata diff", () => {
    expect(unprovencedCapWrites(`db.orders.updateMany({ where, data: { metadata: { refundOwedMinor: { from: null, to: owedMinor } } } })`)).toEqual([]);
  });

  it("a person's figure and a priced cap", () => {
    expect(unprovencedCapWrites(`tx.orders.updateMany({ where, data: { refundOwedMinor: check.amountMinor, refundOwedSource: "person" } })`)).toEqual([]);
    expect(unprovencedCapWrites(`tx.orders.updateMany({ where, data: { refundOwedMinor: queuedCap.owedMinor, refundOwedSource: "cap" } })`)).toEqual([]);
  });
});
