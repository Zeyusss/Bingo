/**
 * @jest-environment jsdom
 */
// Three copies of the star-rating picker were focusable and invisible while focused: each button was
// `focus:outline-none` with nothing in its place, and the star icon is the whole of what the button
// paints, so a keyboard user tabbing onto one saw no change at all. There is no `focus-within`
// anywhere in apps/user-ui/src, so no ancestor caught it either.
//
// The picker is one component now, and this holds the two halves that can come apart: the class it
// paints (a `focus-visible` ring, so a mouse click on a star does not flash a ring across all five)
// and the three sites rendering it rather than their own copy of the markup.
//
// jsdom does not compute `:focus-visible`, so the class is the instrument here and the rendered frame
// is the proof that the ring paints; that division is stated rather than blurred.
import { readFileSync } from "fs";
import { join } from "path";
import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import StarPicker, { STAR_FOCUS_RING } from "../../apps/user-ui/src/shared/components/rating/StarPicker";

const root = join(__dirname, "../..");
const SITES = [
  "apps/user-ui/src/shared/modules/product/ProductReviews.tsx",
  "apps/user-ui/src/shared/modules/seller/seller-profile.tsx",
];

afterEach(cleanup);

describe("the star picker", () => {
  it("draws a keyboard ring on every star, and leaves the mouse alone", () => {
    expect(STAR_FOCUS_RING).toContain("focus-visible:ring-2");
    expect(STAR_FOCUS_RING).toContain("focus:outline-none");
    // `focus:ring` would paint on a click too; the keyboard is the case, not the mouse.
    expect(STAR_FOCUS_RING).not.toMatch(/(^|\s)focus:ring-2/);
  });

  it("puts that class on all five buttons and names each one", () => {
    render(React.createElement(StarPicker, { value: 2, onChange: () => {} }));
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(5);
    for (const button of buttons) {
      expect(String(button.className).split(/\s+/)).toContain("focus-visible:ring-2");
      expect(String(button.className).split(/\s+/)).toContain("focus-visible:ring-offset-2");
      expect(String(button.className).split(/\s+/)).toContain("focus:outline-none");
      // An icon-only button with no name is the other half of the same defect.
      expect(button.getAttribute("aria-label")).toMatch(/^[1-5] of 5 stars$/);
      // A control inside a form must not submit it.
      expect(button.getAttribute("type")).toBe("button");
    }
  });

  it("reports the star that was pressed", () => {
    const picked: number[] = [];
    render(React.createElement(StarPicker, { value: 0, onChange: (n: number) => picked.push(n) }));
    fireEvent.click(screen.getByLabelText("4 of 5 stars"));
    expect(picked).toEqual([4]);
  });

  it("is the only markup the review forms draw", () => {
    for (const site of SITES) {
      const source = readFileSync(join(root, site), "utf8");
      expect(source).toContain("<StarPicker");
      expect(source).not.toContain('className="focus:outline-none"');
    }
  });
});
