/**
 * @jest-environment jsdom
 */
// The about and team pages carry no theme copy and no theme imagery.
//
// The first cut removed the blocks that named another company and left the page reading as a
// handmade store: a stock banner, two flatlays, "About our online store", and a "Why choose
// handmade" section. The rule was too narrow; the reason behind it was not. These cases are the
// ratchet: if the words or the files come back, this reds.
// The two pages mount the site Footer, and the Footer fetches categories on mount. Unmocked, that
// XHR answers "Network Error" after this suite's teardown, the catch's console.error lands
// post-teardown, and jest prints "Cannot log after tests are done" - which flips the process exit
// code to 1 while every suite reports passed (row 3672). This file is about the words on the page,
// not about categories arriving, so the source is mocked here rather than the component learning to
// stay quiet: the component's log is true, it was arriving too late.
jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { categories: [] } })) },
}));

import { render, screen, waitFor } from "@testing-library/react";
import { phraseIsWritten } from "@packages/utils/spec-tree";
import { join } from "path";

const SOURCE_ROOTS = [join(__dirname, "../../apps"), join(__dirname, "../../packages")];
import AboutUs from "../../apps/user-ui/src/app/(routes)/about-us/page";
import OurTeam from "../../apps/user-ui/src/app/(routes)/our-team/page";
import { teamMembers } from "../../apps/user-ui/src/shared/team-members";
import axiosInstance from "../../apps/user-ui/src/utils/axiosInstance";

const THEME_WORDS = [
  "handcrafted journey",
  "About our online store",
  "Why choose handmade",
  "SEEMINGLY ELEGANT DESIGN",
];

const THEME_ASSETS = ["w-our-team-top", "il_500x500", "OIP (1)", "wd-furniture-background"];

const srcs = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("img")).map((img) => img.getAttribute("src") ?? "");

// Row 3672's pin. The reason above says why the source is mocked; this is the case that keeps it
// mocked. Dropping the `jest.mock` does not fail any case in this file - it fails the process, three
// months later, in whichever chunk happens to run this file: every suite reports passed and the exit
// code is 1, which is the least readable failure the tree has. Asserting the property - the module
// the pages fetch through is a stub - reds here instead, on the edit that drops it, for the reason
// it names.
it("mocks the source the Footer fetches its categories from", () => {
  const source = require("../../apps/user-ui/src/utils/axiosInstance").default;
  expect(jest.isMockFunction(source.get)).toBe(true);
});

describe("the about page", () => {
  it("says none of the theme's sentences", () => {
    const { container } = render(<AboutUs />);
    for (const words of THEME_WORDS) expect(container.textContent).not.toContain(words);
  });

  it("loads none of the theme's pictures", () => {
    const { container } = render(<AboutUs />);
    for (const asset of THEME_ASSETS) {
      expect(srcs(container).some((src) => src.includes(asset))).toBe(false);
    }
  });

  it("keeps what this page owns: the heading, the line about who built it, and the founder", () => {
    const { container } = render(<AboutUs />);
    // The banner names the product, not a team: with one person on the page "About Us" is the
    // claim the removed cards were making. The case still asserts a level-1 heading exists, which is
    // what it was written for.
    expect(screen.getByRole("heading", { name: "About Bingo", level: 1 })).toBeTruthy();
    expect(container.textContent).toContain("Developed by");
    // This section said "Our Team" over four cards. There is one person, and the owner chose this
    // wording for both surfaces, so the case names the words the page now carries.
    expect(container.textContent).toContain("About the founder");
  });
});

describe("the team cards", () => {
  it("names the photograph, because it is his", () => {
    // This case used to assert alt="" on every card, and it was right to: all four cards rendered
    // the same photograph, so alt={member.name} announced a named person over a picture that was
    // not them - three of four cards on each page. There is one card now and the photograph is his,
    // so an empty alt tells a screen reader his own portrait is decoration. The assertion flips
    // with the fact, and the reason it flipped is the reason it existed.
    for (const page of [<AboutUs key="a" />, <OurTeam key="t" />]) {
      const { container, unmount } = render(page);
      const alts = Array.from(container.querySelectorAll("img")).map((img) => img.getAttribute("alt"));
      expect(alts.length).toBeGreaterThan(0);
      expect(alts.every((alt) => alt === teamMembers[0].name)).toBe(true);
      unmount();
    }
  });

  it("carries no social links until a member supplies one", () => {
    // Every card carried the same four links, all pointing at one person, so a visitor clicking
    // what looked like somebody else's LinkedIn landed on Zeyad's. The row comes back per person.
    for (const page of [<AboutUs key="a" />, <OurTeam key="t" />]) {
      const { container, unmount } = render(page);
      // The placeholder links all pointed at one person's accounts, so that is what this pins: no
      // card may link to a named person's profile until that person supplies their own. The site
      // footer's own social links are a different thing and are not in scope here.
      const placeholders = Array.from(container.querySelectorAll("a")).filter((a) =>
        /zeyad/i.test(a.getAttribute("href") ?? ""),
      );
      expect(placeholders).toHaveLength(0);
      // A negative case is only about a real thing while the thing can happen at all. The card's
      // social href is not a literal in the source - it is `member.linkedin`, rendered when a
      // member carries one - so what makes this assertion live is that the field is still read
      // here. Without that, "no card links to a named person" would be a case about a URL shape
      // nothing writes, which is the failure this sweep exists to catch.
      expect(phraseIsWritten(SOURCE_ROOTS, "member.linkedin")).toBe(true);
      unmount();
    }
  });
});

describe("the team page", () => {
  it("has a heading, which it did not have at all before", () => {
    render(<OurTeam />);
    // The heading it gained then said "Our team", which was true of four cards; with one person the
    // owner renamed the page, and the case follows the page rather than the wording it replaced.
    expect(screen.getByRole("heading", { name: "About the founder", level: 1 })).toBeTruthy();
  });

  it("says none of the theme's sentences and loads none of its pictures", () => {
    const { container } = render(<OurTeam />);
    for (const words of THEME_WORDS) expect(container.textContent).not.toContain(words);
    for (const asset of THEME_ASSETS) {
      expect(srcs(container).some((src) => src.includes(asset))).toBe(false);
    }
  });
});

describe("the double this file installs", () => {
  it("carries the footer's categories read, which is why nothing races the teardown", async () => {
    // The pages mount the Footer and it reads its categories on mount. That read goes through the
    // mocked instance at the top of this file - and that is the whole reason the catch's console.error
    // cannot land after this suite's teardown. Delete the `jest.mock` and this module is the real
    // axios instance again, `get` stops being a mock, and the assertion below throws instead of
    // passing: the case fails for the mock's absence and says so in its name.
    render(<AboutUs />);
    // Named rather than left to the matcher: without the mock this module is the real instance, and
    // the sentence below is the one a reader needs - not "received value must be a mock".
    if (!jest.isMockFunction(axiosInstance.get)) {
      throw new Error(
        "the axios instance is the real one: the jest.mock at the top of this file is gone, so the footer's categories read races this suite's teardown again",
      );
    }
    await waitFor(() => expect(axiosInstance.get).toHaveBeenCalled());
    expect(axiosInstance.get).toHaveBeenCalledWith("/product/api/categories-with-count");
  });
});
