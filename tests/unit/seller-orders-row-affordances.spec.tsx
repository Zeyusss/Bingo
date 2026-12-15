// One cosmetic fact about the seller orders list, pinned where a unit case can hold it.
//
// jsdom does not lay out, so it is not measured here: what is pinned is the class that carries the
// rule, because that class is what a later edit removes without noticing. The fault was found by
// looking at the rendered page, and it is the kind no assertion of behaviour would ever catch.
//
// The row opens on a click, so a press-and-move across it painted a text selection over half the
// row - which reads as the row having been picked, and then does nothing when the mouse comes up.
import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(
  join(__dirname, "../..", "apps/seller-ui/src/app/(routes)/dashboard/orders/page.tsx"),
  "utf8"
);

/** The class list of the row that toggles the panel on a click. */
const clickableRowClass = (): string => {
  const match = source.match(/<TableRow\s+className=\{`(cursor-pointer[^`]*)`/);
  return match ? match[1] : "";
};

describe("the seller orders row", () => {
  it("does not paint a text selection when a drag crosses it", () => {
    const className = clickableRowClass();
    // The row is still the click target - a guard that removed the cursor would be a different
    // row, and this case would pass on a list that no longer opens at all.
    expect(className).toContain("cursor-pointer");
    expect(className).toContain("select-none");
  });

  it("keeps the panel it opens selectable, because that is what a seller copies out", () => {
    // The guard belongs to the row, not to the table: the personalization text in the opened
    // panel is the one thing on this screen a seller has a reason to select.
    const panel = source.slice(source.indexOf("id={`order-panel-"));
    expect(panel.length).toBeGreaterThan(0);
    expect(panel.slice(0, 400)).not.toContain("select-none");
  });
});
