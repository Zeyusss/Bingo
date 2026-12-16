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

/**
 * The class list of the row that toggles the panel on a click.
 *
 * Found wherever className sits inside the tag, because the row carries other attributes
 * (data-open, aria-expanded) and their order is not a behaviour. The pattern this replaces anchored
 * on `<TableRow className` and returned an empty string the moment an attribute was added in front
 * of it - an empty class list rather than a parse failure. The tempered part keeps the search inside
 * one tag: it may cross any attribute but stops at the next `<TableRow`, so it cannot wander into a
 * later row to find a class list. That is still a text match and not a render: it does not parse
 * JSX, it cannot tell a tag from the same text in a comment, and it takes the first className whose
 * template starts with cursor-pointer.
 */
const clickableRowClass = (): string => {
  const match = source.match(
    /<TableRow\b(?:(?!<TableRow\b)[\s\S])*?className=\{`(cursor-pointer[^`]*)`/
  );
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
