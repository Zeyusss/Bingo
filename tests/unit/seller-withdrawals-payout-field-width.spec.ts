// The payout form's first field gets at least 260 of a 390 viewport.
//
// Case 94 in tests/ui/ui.mjs is the rendered measurement: it opens /dashboard/withdrawals at 390,
// opens the payout form and reads the first field's box. It measured 258 on 2bb02da6, and three
// paddings plus two borders make that number:
//
//   the page's own px-6        24
//   the "Ask for money" card   24   (p-6)
//   the form's panel           16   (p-4)
//   two 1px borders             2
//                              ---
//                              66 a side, so 390 - 132 = 258
//
// Every card in that chain nests inside the one before it, which is how a phone comes to spend 66
// pixels a side on padding and leaves the control that has to hold a rail name and a mask the
// rest. The page and its cards now take the mobile step the rest of the dashboard already uses
// (px-4 sm:px-6, p-4 sm:p-6, p-4 sm:p-5), which is 50 a side and 290 for the field, and changes
// nothing from 640 up.
//
// The browser case is the rendered proof. This pins the paddings that number is made of, the way
// payout-destination-picker-fits.spec.ts pins its class: a padding put back is one word in a diff
// and shows up an hour later as a red browser run. On the tree before this change both cases here
// fail, and the second one fails with the 258 case 94 reports.
//
// What it does not cover: the field's right edge against the viewport, which case 94 also asserts,
// and any box this arithmetic does not see - the panel is the last one before the field today, and
// a wrapper added between them would make this sum a claim about the wrong chain.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = join(
  process.cwd(),
  "apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx",
);

/** The class attribute whose value contains `at`, read from the source around that index. */
const classAttributeAround = (source: string, at: number): string => {
  const start = source.lastIndexOf('className="', at);
  const end = source.indexOf('"', at);
  if (start < 0 || end < 0) throw new Error(`cannot read a class attribute around offset ${at}`);
  return source.slice(start + 'className="'.length, end);
};

/** The class attribute of the one element carrying `fragment`. */
const classesCarrying = (source: string, fragment: string): string => {
  const at = source.indexOf(fragment);
  if (at < 0) throw new Error(`the page has no class attribute carrying "${fragment}"`);
  return classAttributeAround(source, at);
};

/**
 * The horizontal padding a class attribute applies at 390, in pixels.
 *
 * Only unprefixed utilities count: the smallest breakpoint is sm (640), so anything behind a
 * variant is not on at 390. `px-*` wins over `p-*` on one element, as it does in CSS.
 */
const horizontalPadding = (classes: string): number => {
  let padding = 0;
  for (const token of classes.split(/\s+/)) {
    if (!token || token.includes(":")) continue;
    const match = /^p([xy]?)-(\d+(?:\.\d+)?)$/.exec(token);
    if (!match || match[1] === "y") continue;
    padding = Number(match[2]) * 4;
  }
  return padding;
};

describe("the payout form's first field at 390", () => {
  const source = readFileSync(PAGE, "utf8");
  const page = classesCarrying(source, "max-w-5xl");
  const panel = classesCarrying(source, "sm:col-span-2 rounded-xl border border-gray-200 bg-gray-50");
  // Located by the heading it holds rather than by its padding, so the arithmetic below reads the
  // card's real classes on any tree: a spec that could only find the fixed card would go red with
  // "no such class" instead of with the width it exists to measure.
  const askAt = source.indexOf("Ask for money");
  if (askAt < 0) throw new Error("the withdrawals page no longer has an 'Ask for money' card");
  const card = classAttributeAround(
    source,
    source.lastIndexOf("rounded-2xl border border-gray-200 bg-white", askAt),
  );

  it("gives the page and the card that holds the form the mobile step", () => {
    expect(page).toContain("px-4");
    expect(page).toContain("sm:px-6");
    expect(card).toContain("p-4");
    expect(card).toContain("sm:p-6");
  });

  it("leaves at least 260 of the 390 viewport for the field", () => {
    // The card and the panel carry a 1px border each; nothing else in the chain has one.
    const borders = 2;
    const perSide =
      horizontalPadding(page) + horizontalPadding(card) + horizontalPadding(panel) + borders;
    const field = 390 - 2 * perSide;
    // 65 a side is the most this viewport can spend and still pass. The tree before this change
    // spent 66, which is the 258 case 94 measured.
    expect(perSide).toBeLessThanOrEqual(65);
    expect(field).toBeGreaterThanOrEqual(260);
  });
});
