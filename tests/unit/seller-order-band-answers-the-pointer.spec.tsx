/**
 * @jest-environment jsdom
 */
// The seller order's band answers the pointer, and the sentence in it can be copied.
//
// The band under a seller order row is part of the row's own click target - it carries the same
// `onClick` - and it was styled `cursor-pointer select-none hover:bg-transparent`: a strip that
// invites a click and then does not move, over the one line a seller actually copies out, the
// buyer's sentence. The row above it is `select-none` on purpose (a drag across the order id came
// up highlighted, which reads as a row that was picked and then did nothing on release), so the
// band is where the two properties have to part company.
//
// A source case rather than a render: mounting this page means the table, its query and its
// expanded panel, and what can rot is the class string, not the click. The counts are exact so a
// second `select-none` or a second opt-out of the tint has to be argued for rather than added.

import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const PAGE = "apps/seller-ui/src/app/(routes)/dashboard/orders/page.tsx";

// Comments are stripped before the counts: the explanation beside the band quotes the class strings
// it is explaining, and a case that counted them would be counting the prose rather than the code.
const source = () =>
  fs
    .readFileSync(path.join(ROOT, PAGE), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;

it("tints the band like the row and leaves the buyer's sentence selectable", () => {
  const page = source();
  // The band no longer opts out of the hover tint.
  expect(page).not.toContain("hover:bg-transparent");
  // One select-none left, the row's own. The band carried the second.
  expect(count(page, /cursor-pointer select-none/g)).toBe(1);
  // Both the row and its band now answer the pointer the same way.
  expect(count(page, /hover:bg-orange-50\/30/g)).toBe(2);
});

it("does not toggle the band's row on the click that ends a selection", () => {
  const page = source();
  // A drag-select over the buyer's sentence ends with a click on the band, and that click used to
  // close the panel holding the sentence the seller had just selected. The handler asks whether a
  // selection is live before it toggles.
  expect(page).toContain("window.getSelection()");
  // The bare handler is the row's alone now: the band's is the guarded one above.
  expect(count(page, /onClick=\{\(\) => toggleOpenRow\(/g)).toBe(1);
});

it("pins the open band to the row's own tint, hover included", () => {
  const page = source();
  // A hover rule beats a plain background utility, so an open band that pinned only the background
  // went back to 30 per cent under the pointer while the open row above it stayed at 60. Both pin
  // the same pair.
  expect(count(page, /bg-orange-50\/60 hover:bg-orange-50\/60/g)).toBe(2);
  // And no open branch pins the background alone, which is the shape that left the hover in force.
  expect(count(page, /"bg-orange-50\/60"/g)).toBe(0);
});
