// A base that outlives its cap prices the next cap against a figure from an older
// obligation, and a cap written without a base is priced as though the whole order's
// history settled against it (row 1300). Both are structural: no single reader can see
// them, because each write looks right on its own. These are the tripwires.
//
// The scan is over the source text, so it has to survive formatting. A first version
// matched `refundOwedMinor: null,` on one line and passed twelve of twelve after a
// clear was rewritten in block style with the `null,` on the line below - a blind spot
// that two cap sites in orders.ts already sat in. Everything is therefore normalised to
// one line first, and the base is looked for in a window after the key rather than on
// the same line as it.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "../..");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.spec\.|\.test\./.test(entry.name)) out.push(full);
  }
  return out;
};

// Every source tree in the repo, not a list of the files that happen to write a cap
// today: a writer added in a ninth file is exactly the one a fixed list stops seeing.
const SOURCES = ["apps", "packages"].flatMap((top) => {
  const root = join(ROOT, top);
  return readdirSync(root).flatMap((app) => {
    const src = join(root, app, "src");
    try {
      statSync(src);
    } catch {
      return [];
    }
    return walk(src);
  });
});

const sources = () =>
  SOURCES.map((file) => ({ file: relative(ROOT, file), flat: readFileSync(file, "utf8").replace(/\s+/g, " ") }));

const CLEAR = /refundOwedMinor: null\b/g;
const CAP = /refundOwedMinor: (?:Math\.max|owedMinor|check\.amountMinor|refundStatus|refundOutcome)/g;

// The window ends at the next `refundOwedMinor`, which is the next write: a plain
// character count runs past the end of the object literal and finds the base belonging
// to the statement after it, which is how a block-style clear with the base dropped
// still passed. `maxWithin` is only a backstop.
const offendersFor = (pattern: RegExp, maxWithin: number) => {
  const offenders: string[] = [];
  for (const { file, flat } of sources()) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(flat))) {
      const next = flat.indexOf("refundOwedMinor", match.index + 1);
      const end = Math.min(next === -1 ? flat.length : next, match.index + maxWithin);
      const window = flat.slice(match.index, end);
      if (!window.includes("refundSettledBaseMinor")) {
        offenders.push(`${file}: ${flat.slice(Math.max(0, match.index - 40), Math.min(flat.length, match.index + 80))}`);
      }
    }
  }
  return offenders;
};

describe("the scan reaches the whole tree", () => {
  it("reads every source file, so a writer in a new file is scanned", () => {
    expect(SOURCES.length).toBeGreaterThan(200);
  });
});

describe("a write that clears the cap clears the base with it", () => {
  it("finds no clear without a base in the same write", () => {
    expect(offendersFor(CLEAR, 160)).toEqual([]);
  });
});

describe("a write that records a cap records the marker it is measured from", () => {
  it("finds no cap write without a base in the same write", () => {
    expect(offendersFor(CAP, 900)).toEqual([]);
  });

  // The base has to come from the row the cap came from. A read of its own is a second
  // instant: a settlement landing between the row load and that read makes the cap stale
  // by exactly what the base is fresh by, and the reader overstates what is owed by it.
  // The helper is the shape that does that, so no writer outside the module that defines
  // it may call it.
  it("finds no cap write that reads the marker with a query of its own", () => {
    const helper = "apps/order-service/src/utils/order-refund-record.ts";
    const callers = sources()
      .filter(({ file, flat }) => file !== helper && /settledMarkerMinor\s*\(/.test(flat))
      .map(({ file }) => file);
    expect(callers).toEqual([]);
  });

  // And in orders.ts each base is the row's own field, named: the four cap sites there
  // price from a row they already hold, so `order.refundSettledMinor` is the figure in
  // the same instant as the cap. case-decision.ts is not held to this: its cap is the
  // decision's amount, not a column of a loaded row, and its base is read inside the
  // transaction that writes it.
  it("prices every cap in orders.ts from the marker on the row it already holds", () => {
    const orders = sources().filter(({ file }) => file.endsWith("controllers/order/orders.ts"));
    expect(orders).toHaveLength(1);
    const flat = orders[0].flat;
    const offenders: string[] = [];
    CAP.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CAP.exec(flat))) {
      const next = flat.indexOf("refundOwedMinor", match.index + 1);
      const end = Math.min(next === -1 ? flat.length : next, match.index + 900);
      const window = flat.slice(match.index, end);
      // The base expression itself, not just somewhere in the window: two writes can sit
      // within the window of one another, and the next write's base would then answer for
      // this one.
      const base = window.slice(window.indexOf("refundSettledBaseMinor"), window.indexOf("refundSettledBaseMinor") + 200);
      if (!base.includes("refundSettledMinor")) {
        offenders.push(flat.slice(Math.max(0, match.index - 40), Math.min(flat.length, match.index + 80)));
      }
    }
    expect(offenders).toEqual([]);
  });
});
