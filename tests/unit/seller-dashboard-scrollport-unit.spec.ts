// The dashboard's scrollport states one viewport unit, because the browser harness cannot see
// the difference between two.
//
// The layout's content div is the scrollport the withdrawals page's sticky Save row resolves
// against: `data-scroll-container`, `height: "100dvh"`. It also carried `minHeight: "100vh"` from
// when its height was auto, where that only meant "at least a screen". Pinning the height turned
// the floor into the constraint - vh is the large viewport and dvh the visible one, so on a phone
// with its chrome showing 100vh is the taller number, min-height wins, the scrollport's bottom
// sits below the visible bottom, and a `sticky bottom-0` row pins off screen by exactly the
// chrome height. That is the same shape as the 1303-versus-844 miss this cut fixes, smaller, on
// the phones the cut exists for.
//
// The rendered case cannot catch it. Headless Chromium at 390x844 has no dynamic chrome, so vh
// and dvh are the same number there and every state tests/ui/ui.mjs measures is desktop-shaped:
// a green ui-flows run is not evidence about a phone. This is a spelling check by nature - it
// reads the style object, not the browser - and it is here because it is the only place the
// regression can be caught mechanically. It fails on the tree before this change, on both of the
// first two cases.
//
// What it does not cover: whether the element actually scrolls, or where a sticky child lands,
// which the browser case measures; and whether the browser reading the page supports `dvh` - one
// that does not drops the declaration, and the div falls back to the height of its content, which
// is the shape before this cut rather than a wrong one.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LAYOUT = join(
  process.cwd(),
  "apps/seller-ui/src/app/(routes)/dashboard/layout.tsx",
);
const source = readFileSync(LAYOUT, "utf8");

/** The style object on the element that carries `data-scroll-container`, as text. */
const scrollportStyle = (): string => {
  const at = source.indexOf('data-scroll-container=""');
  if (at < 0) throw new Error("the dashboard layout has no element carrying data-scroll-container");
  const start = source.indexOf("style={{", at);
  if (start < 0) throw new Error("the scrollport carries no style object");
  const end = source.indexOf("}}", start);
  if (end < 0) throw new Error("the scrollport's style object is not closed");
  return source.slice(start, end);
};

describe("the dashboard scrollport is one screen tall in one unit", () => {
  it("pins its height with a viewport unit", () => {
    expect(scrollportStyle()).toMatch(/height:\s*"100dvh"/);
  });

  it("carries no min-height, which wins over the height whenever its unit is the larger one", () => {
    expect(scrollportStyle()).not.toMatch(/minHeight/);
  });

  it("states no viewport unit other than dvh, so vh cannot become the constraint", () => {
    expect(scrollportStyle().match(/\b\d+vh\b/g) ?? []).toEqual([]);
  });

  it("is the named scroll container, and scrolls vertically", () => {
    const at = source.indexOf('data-scroll-container=""');
    const classes = source.slice(at, at + 400).match(/className="([^"]*)"/);
    if (!classes) throw new Error("the scrollport carries no className to read");
    expect(classes[1]).toContain("overflow-y-auto");
  });
});
