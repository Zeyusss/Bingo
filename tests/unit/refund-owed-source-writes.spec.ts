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
// The tree's own comment reader: it blanks a comment's characters and keeps its length and line
// numbers, so a sentence about the field is not a write to it and a reported line still lines up.
//
// Required rather than imported because the helper is plain JavaScript with no declaration file, and
// the two specs that already read it carry a recorded TS7016 each. A third would be a new baseline
// error for a spec that only reads text, which is the wrong thing to add to a ratchet.
const { stripComments } = require("../../scripts/lib/strip-comments") as {
  stripComments: (source: string) => string;
};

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
const flat = (text: string) => stripComments(text).replace(/\s+/g, " ");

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

/**
 * Every source stamp in one source text, with the object keys it hangs from, outermost first.
 *
 * A stamp is only a write stamp when the object it sits in is the one being written. `where:` is a
 * read: the figure beside that stamp is a predicate (`{ gt: 0 }`), which the walk deliberately does
 * not treat as a figure - so counting the stamp would demand a figure the matcher is right to
 * refuse, and the pair would be unsatisfiable rather than informative.
 *
 * The scan is a stack over the flattened text rather than a look-behind regex, because the answer
 * depends on nesting: a `where:` inside a write's `data:` is still a write's own clause and must
 * count, which a nearest-keyword search gets backwards. Strings are skipped so a brace in a
 * sentence cannot open or close a level.
 */
const sourceStamps = (text: string): Array<{ text: string; keys: string[] }> => {
  const body = flat(text);
  const stamps: Array<{ text: string; keys: string[] }> = [];
  const keys: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (quote) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") {
      // A key, or the variable an object is assigned to: the queue's filter is built as
      // `const where = { OR: [...] }` and passed as shorthand, so its arms hang from an assignment
      // rather than from a `where:` key. Both spellings are the same fact about the object.
      const key = /([A-Za-z0-9_$]+)\s*[:=]\s*$/.exec(body.slice(Math.max(0, i - 48), i));
      keys.push(key ? key[1] : "");
      continue;
    }
    if (char === "}") {
      keys.pop();
      continue;
    }
    if (body.startsWith("refundOwedSource:", i)) {
      const stamp = /^refundOwedSource: "(?:person|cap)"/.exec(body.slice(i, i + 48));
      if (stamp) stamps.push({ text: stamp[0], keys: [...keys] });
    }
  }
  return stamps;
};

/** The keys an object hangs from that make it a read rather than the object being written. */
const FILTER_KEYS = new Set(["where", "having", "filter"]);

/** The keys that make an object a write, so a filter nested inside one is still the write's clause. */
const WRITE_KEYS = new Set(["data", "create", "update", "upsert"]);

/**
 * Whether a stamp is a predicate rather than a write. Fails closed: a stamp with no enclosing key,
 * or with a chain this does not recognise, is a stamp - an unclassifiable stamp is not a licence to
 * skip it, which is the shape that would let a renamed filter silently stop being counted.
 */
const isFilterStamp = (keys: string[]) =>
  keys.some((key) => FILTER_KEYS.has(key)) && !keys.some((key) => WRITE_KEYS.has(key));

/** The stamps in one source text that are writes, which is what the walk has to keep up with. */
export const countedStamps = (text: string) =>
  sourceStamps(text).filter((stamp) => !isFilterStamp(stamp.keys)).map((stamp) => stamp.text);

/** What the tree carries, read straight off the files, to be compared against what the matcher walks. */
/** A file as the census reads it: comments blanked, so the count is about code. */
const sourceOf = (file: string) => stripComments(readFileSync(file, "utf8"));

const stampsIn = () => SOURCES.flatMap((file) => countedStamps(sourceOf(file)));

/** What the matcher walks in the tree: the only figure that proves the walk is still looking. */
const figuresWalked = () => SOURCES.flatMap((file) => capFigureWrites(sourceOf(file)));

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

  it("counts the walk and the stamps in the same number, not merely in the same direction", () => {
    // The direction is not enough on its own: a stamp this scan stopped counting would leave the
    // walk free to stop matching the site it belongs to, and `walked >= stamped` would still hold
    // because the number it is compared against shrank with it. Both halves are counted through
    // their own matcher, so the equality is the two of them meeting in the middle.
    expect(stampsIn().length).toBe(figuresWalked().length);
  });
});

describe("a stamp is a write stamp only where it is written", () => {
  it("counts the one in a write's data, and the one beside it in the same statement's where", () => {
    expect(
      countedStamps(`db.orders.updateMany({ where: { id, refundOwedSource: "person" }, data: { refundOwedMinor: owed, refundOwedSource: "person" } })`),
    ).toEqual(['refundOwedSource: "person"']);
  });

  it("does not count a predicate, which is the shape the queue's fifth arm is", () => {
    // The arm's figure is a range, so the walk does not see it and never will: counting its stamp
    // made the pair unsatisfiable, which is what this cut exists to fix.
    expect(countedStamps(`db.orders.findMany({ where: { refundStatus: { isSet: false }, refundOwedSource: "person", refundOwedMinor: { gt: 0 } } })`)).toEqual([]);
  });

  it("still counts a where nested inside a write, because that clause belongs to the write", () => {
    // The shape condition: a filter is skipped for being a read, and a filter inside `data:` is not
    // a read of its own - it is the write's own clause, so it counts.
    expect(countedStamps(`db.orders.update({ where: { id }, data: { items: { deleteMany: { where: { refundOwedSource: "person" } } } } })`)).toHaveLength(1);
  });

  it("does not count a comment that mentions the field, so a sentence cannot add a stamp", () => {
    // This pins the property going forward, and it does NOT red on the old reader: the regexes
    // that preceded the comment reader blanked a comment wherever it started, so a comment never
    // added a stamp under them either. It is here because the census is meant to answer "does
    // every cap write record its source", and a reader that stopped blanking prose would answer it
    // about sentences. The case below is the one that reds on the old reader.
    const source = [
      '// A writer records refundOwedSource: "cap" when the figure was priced by code.',
      'db.orders.updateMany({ data: { refundOwedMinor: owed, refundOwedSource: "cap" } });',
    ].join("\n");

    expect(countedStamps(source)).toEqual(['refundOwedSource: "cap"']);
    expect(capFigureWrites(source)).toHaveLength(1);
    // A comment with no write under it is not a stamp at all.
    expect(countedStamps('// refundOwedSource: "cap"\nconst unrelated = 1;')).toEqual([]);
  });

  it("does not let a string swallow the write beside it, which is what a line regex did", () => {
    // The shape that separated the two readers: cutting a line at its first `//` also cuts a URL
    // inside a string, and everything after it on that line - here, the write itself. The comment
    // reader leaves strings alone, so the site is still seen.
    const source = 'db.orders.updateMany({ where: { note: "https://example.com/x" }, data: { refundOwedMinor: owed, refundOwedSource: "cap" } });';

    expect(countedStamps(source)).toEqual(['refundOwedSource: "cap"']);
    expect(capFigureWrites(source)).toHaveLength(1);
  });

  it("counts a stamp it cannot place, rather than skipping it", () => {
    // Fail closed: no enclosing object at all, and a chain with neither kind of key.
    expect(countedStamps(`const patch = { refundOwedSource: "person" };`)).toHaveLength(1);
    expect(countedStamps(`db.orders.updateMany({ data: { nested: { refundOwedSource: "cap" } } })`)).toHaveLength(1);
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

  it("reports a figure whose source arrives through a spread, rather than passing it", () => {
    // The blind spot this scan has, pinned where the next reader of the guard will find it: the
    // source is looked for inside the same window as the figure, so a stamp a helper builds and
    // spreads into the write is not seen - the helper returns `refundOwedSource: source`, which is
    // not one of the two literals, and the spread carries no key of its own. The failure direction
    // is the safe one: the figure is reported as unprovenced rather than accepted, so the shape
    // cannot slip through green. What it costs is a false positive, and the way out of it is to
    // write the literal beside the figure rather than to widen the scan.
    const source = [
      'const chosenSource = (source: "person" | "cap") => ({ refundOwedSource: source });',
      'db.orders.updateMany({ where: { id }, data: { refundOwedMinor: owed, ...chosenSource("person") } });',
    ].join("\n");

    const findings = unprovencedCapWrites(source);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("no source");
  });
});
