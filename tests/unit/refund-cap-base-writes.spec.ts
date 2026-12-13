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

// A cap figure also appears in what a screen SENDS. A request body is not a write: it has
// no base to give, and demanding one there is a false positive that a lane answers by
// renaming the field until the scan stops seeing it - the guard worked around rather than
// obeyed, and the field left less readable for the next person deciding whether a cap is
// being written.
//
// So a match inside the argument list of a client call is skipped. The test walks back to
// the parenthesis that encloses the match and asks what it is called; it is not a
// statement cut and it has no character budget, because both of those leak: a `;` cut
// misses a write chained onto a request in the same statement, and a fixed lookback misses
// a `post(` behind a long payload. It is keyed on the call and not on the path, because a
// Next route handler under a UI app does write to the database and must stay caught.
//
// The callee may be dotted, and it has to be: the admin refunds page sends its cap through
// `axiosInstance.post(`, not a bare `post(`, so a pattern that only accepted the bare name
// exempted a call shape the app does not use and reported the one it does. That is how this
// guard went red on a page whose payload was correct - the exemption passed its own case and
// missed the caller. What the dotted branch newly skips was enumerated rather than assumed:
// at the head that sends the payload there is exactly one match it exempts, that call, and
// nothing else in apps/ or packages/ changes side.
const CLIENT_CALL =
  /(?:^|[^.\w])(?:post|put|patch|fetch|fetchJson|request)\s*$|\.(?:post|put|patch|fetch|fetchJson|request)\s*$/;

const isClientPayload = (flat: string, index: number) => {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const ch = flat[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) return CLIENT_CALL.test(flat.slice(Math.max(0, i - 40), i));
      depth--;
    } else if (ch === ";" && depth === 0) {
      return false;
    }
  }
  return false;
};

// The window ends at the next `refundOwedMinor`, which is the next write: a plain
// character count runs past the end of the object literal and finds the base belonging
// to the statement after it, which is how a block-style clear with the base dropped
// still passed. `maxWithin` is only a backstop.
const offendersFor = (
  pattern: RegExp,
  maxWithin: number,
  files: { file: string; flat: string }[] = sources(),
) => {
  const offenders: string[] = [];
  for (const { file, flat } of files) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(flat))) {
      if (isClientPayload(flat, match.index)) continue;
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

  // And in orders.ts each base is the row's own field, named: the four cap sites there
  // price from a row they already hold, so `order.refundSettledMinor` is the figure in
  // the same instant as the cap. case-decision.ts is not held to this: its cap is the
  // decision's amount, not a column of a loaded row, and its base is read inside the
  // transaction that writes it.
  // The promotion of the order's refund status is one descriptor with two callers, and the
  // one-writer census counts statements rather than callers - so a third caller would leave
  // the census unchanged and would not red anything. This names the set, which is the only
  // way the set can be wrong loudly: a new route that promotes the column has to come here
  // and say so, and a caller that quietly stops calling it is the same edit.
  it("has exactly two callers of the status promotion, and names them", () => {
    const helper = "apps/order-service/src/utils/order-refund-record.ts";
    const callers = sources()
      .filter(({ file, flat }) => file !== helper && /refundStatusPromotion\s*\(/.test(flat))
      .map(({ file }) => file)
      .sort();
    expect(callers).toEqual([
      "apps/order-service/src/controllers/order/cases.ts",
      "apps/order-service/src/utils/case-decision.ts",
    ]);
  });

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

// The skip is keyed on the call a match sits inside, not on the file's path, and these
// cases are deliberately the same path: a Next app can hold a page that posts a cap
// figure and a route handler that writes one, and a scope that stopped seeing the second
// while skipping the first would be a smaller guard wearing a precise one's clothes.
describe("a cap figure in a request body is not a write", () => {
  const file = "apps/admin-ui/src/app/dashboard/refunds/page.tsx";

  it("allows the client payload the admin screen sends", () => {
    // The shape the page actually uses: the callee is a method on the axios instance, not a
    // bare `post(`. A fixture written with the bare name passes whether or not the dotted
    // branch works, which is exactly how the exemption came to miss its own caller.
    const page = `await axiosInstance.post(\`/order/api/cases/case-1/clear-unattributed\`, { amountMinor: 0, refundOwedMinor: owedMinor }, { requestOptions: { quiet: true } });`;
    expect(offendersFor(CAP, 900, [{ file, flat: page }])).toEqual([]);
  });

  it("allows it when the payload is long enough to push the call name out of a lookback", () => {
    const page = `await axiosInstance.post('/clear-unattributed', { note: '${"x".repeat(430)}', refundOwedMinor: owedMinor });`;
    expect(offendersFor(CAP, 900, [{ file, flat: page }])).toEqual([]);
  });

  // A scan's fixtures are written by whoever wrote the pattern, so a passing fixture proves the
  // pattern matches the fixture, not that it covers the tree. This one is the coverage side of
  // the widening: the skip must stay scoped to the call that ENCLOSES the match, so a cap write
  // inside a callback passed to a client call is still reported, in the same dotted syntax the
  // widening newly accepts.
  it("still catches a cap write inside a callback passed to a client call", () => {
    const inside = `await axiosInstance.post('/clear-unattributed', { amountMinor: 0 }, () => tx.orders.updateMany({ where: { id: order.id }, data: { refundOwedMinor: owedMinor } }));`;
    expect(offendersFor(CAP, 900, [{ file, flat: inside }])).toHaveLength(1);
  });

  it("still catches a write chained onto a request in the same statement", () => {
    const chained = `await request({ url: '/x' }).then(() => tx.orders.update({ data: { refundOwedMinor: owedMinor } }));`;
    expect(offendersFor(CAP, 900, [{ file, flat: chained }])).toHaveLength(1);
  });

  it("still catches a write in that same file that has no base", () => {
    const route = `const done = await tx.orders.update({ where: { id: order.id }, data: { refundOwedMinor: owedMinor } });`;
    expect(offendersFor(CAP, 900, [{ file, flat: route }])).toHaveLength(1);
  });

  it("still catches a clear in that same file that has no base", () => {
    const route = `await tx.orders.updateMany({ where: { id: order.id }, data: { refundOwedMinor: null } });`;
    expect(offendersFor(CLEAR, 160, [{ file, flat: route }])).toHaveLength(1);
  });
});
