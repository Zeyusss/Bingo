/** @jest-environment jsdom */
// The about page must not count up to a number nothing measured.
//
// It used to carry a band of six animated figures - a founding year, 2000 "HAPPY COSTUMERS", 190
// companies, 1 office, 21 team members, 750 "PROJECTS COMPLETED" - each counted up by a
// `setInterval` to a literal in the file. No API, no env value, nothing measured. A number is a
// worse lie than a picture: nobody doubts a number, they remember it.
//
// The assertion is on the property, not on the numbers that were there. Any figure that counts up
// on this page reds it, whatever it is called and whatever it counts to - which is why it is a
// text-identity check across a timer flush rather than a search for "2000" or for
// "HAPPY COSTUMERS". The band's own copy is asserted separately, because the band is what the
// figures lived in and it left with them.
import React from "react";
import { render, screen, act } from "@testing-library/react";
import fs from "fs";
import path from "path";

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt }),
}));
// The footer is not this page's claim surface: it fetches its own categories, and its async
// state would make "nothing on the page changes on its own" flaky rather than false.
jest.mock("apps/user-ui/src/shared/components/homepage/Footer", () => ({
  __esModule: true,
  default: () => React.createElement("footer", null, "footer"),
}));

import About from "../../apps/user-ui/src/app/(routes)/about-us/page";

it("renders no figure that counts up, and keeps the page's own copy", () => {
  jest.useFakeTimers();
  try {
    const { container } = render(<About />);
    const before = container.textContent ?? "";

    // Long enough for any counter in this file to finish: the six it used to have advanced by
    // 1 to 5 every 30ms to targets in the thousands.
    // act(), not a bare advance: React defers a state update made from a timer until the work
    // is flushed, so without it a page that does count up reads back identical and the check
    // passes over the very thing it exists to catch. Verified by putting a counting band back
    // with different numbers and a different label: it reds.
    act(() => {
      jest.advanceTimersByTime(10000);
    });
    const after = container.textContent ?? "";

    // The property: nothing on this page moves on its own.
    expect(after).toBe(before);

    // And the band that held them is gone, copy and all.
    for (const gone of ["HAPPY COSTUMERS", "FOUNDING YEAR", "PROJECTS COMPLETED", "TEAM MEMBERS", "COMPANY WORK WITH US", "OFFICES", "DEVELOPED BY", "We work through every aspect"]) {
      expect(container.textContent).not.toContain(gone);
    }

    // The stock band image went with the band.
    expect(container.querySelector('img[src*="w-about-us1-infobox-bg"]')).toBeNull();

    // The mechanism, read from the file rather than from a flush: each figure was a chain of
    // setTimeout callbacks that re-armed until it reached its literal. No timer on this page
    // drives a figure, and none is needed for anything else here.
    const pagePath = path.resolve(__dirname, "../../apps/user-ui/src/app/(routes)/about-us/page.tsx");
    const src = fs.readFileSync(pagePath, "utf8");
    expect(src.length).toBeGreaterThan(2000); // the file was found, not an empty read
    expect(src).not.toMatch(/setTimeout|setInterval/);

    // The page still says what it is: its own heading and its team. The second heading this case
    // used to require - "About our online store" - was the theme's, and #1755 removed it because a
    // marketplace is not a store. The claim this case exists for is that the page renders and that
    // its own copy is on it, so it asserts the team it still shows.
    expect(screen.getByRole("heading", { name: "About Bingo" })).toBeTruthy();
    // The heading lost its split initial when the section stopped being about a team: it is now
    // one plain string, "About the founder", with no <strong> inside it. That also settles the
    // jsdom-versus-Chrome question this comment used to carry - a single text node cannot be joined
    // with or without a space by two different engines - so the name is asserted whole.
    expect(screen.getByRole("heading", { name: "About the founder" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "About our online store" })).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});
