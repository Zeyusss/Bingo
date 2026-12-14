/**
 * @jest-environment jsdom
 */
// The founder page is one card, and the verifier's frames found five things on it that neither the
// source nor a render had shown: the heading ran edge to edge at 390, the page had no footer at all,
// the chrome around it still said "Our Team" and credited "BINGO TEAM", his own photograph carried
// alt="" as if it were decorative, and the card floated in a band of white.
//
// Each of those is one line, and each is pinned here so the next rewrite has to keep it. The page
// assertions walk the render; the chrome assertions read the two components, because the nav and the
// footer are shared and the claim is about the words they print.
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { categories: [] } })) },
}));

import { readFileSync } from "fs";
import { join } from "path";
import React from "react";
import { render, screen } from "@testing-library/react";

import OurTeam from "../../apps/user-ui/src/app/(routes)/our-team/page";
import About from "../../apps/user-ui/src/app/(routes)/about-us/page";
import { teamMembers } from "../../apps/user-ui/src/shared/team-members";

const SRC = join(__dirname, "../..", "apps/user-ui/src");
const topBar = readFileSync(join(SRC, "shared/components/homepage/TopBar.tsx"), "utf8");
const footer = readFileSync(join(SRC, "shared/components/homepage/Footer.tsx"), "utf8");

describe("the founder page at a narrow width", () => {
  it("gives the heading side padding, so it cannot run edge to edge", () => {
    const { container } = render(React.createElement(OurTeam));
    const heading = container.querySelector("h1");
    expect(heading).not.toBeNull();
    // The padding is on the section the heading sits in, so the card shares it.
    const section = heading!.closest("section");
    expect(section).not.toBeNull();
    expect(section!.className).toMatch(/\bpx-\d/);
    // And the card does not sit in a band of white: the section ends with bottom padding.
    expect(String(section!.className)).toMatch(/\bpb-16\b/);
  });

  it("ends with the site footer, like every other page", () => {
    render(React.createElement(OurTeam));
    // The footer is the page's contentinfo landmark; a page without one simply has none.
    expect(screen.getByRole("contentinfo")).toBeTruthy();
  });

  it("describes his photograph instead of calling it decorative", () => {
    for (const Page of [OurTeam, About]) {
      const { container, unmount } = render(React.createElement(Page));
      const images = Array.from(container.querySelectorAll("img"));
      const card = images.find((image) => String(image.getAttribute("src")).includes("zeyad"));
      expect(card).toBeTruthy();
      // His own photograph with his name beside it is content, not decoration.
      expect(card!.getAttribute("alt")).toBe(teamMembers[0].name);
      unmount();
    }
  });
});

describe("the chrome around it", () => {
  it("says About and Founder, not About Us and Our Team", () => {
    expect(topBar).not.toMatch(/>\s*Our Team\s*</);
    expect(topBar).not.toMatch(/>\s*About Us\s*</);
    expect(topBar).toMatch(/>\s*Founder\s*</);
    expect(topBar).toMatch(/>\s*About\s*</);
    // Both links still go where they went.
    expect(topBar).toContain('href="/about-us"');
    expect(topBar).toContain('href="/our-team"');
  });

  it("carries the same two names in the footer's quick links", () => {
    expect(footer).not.toMatch(/>\s*Our Team\s*</);
    expect(footer).not.toMatch(/>\s*About Us\s*</);
    expect(footer).toMatch(/>\s*Founder\s*</);
  });

  it("credits nobody with a team", () => {
    expect(footer).not.toMatch(/BINGO TEAM/i);
    expect(footer).not.toMatch(/\bTEAM\b/);
  });
});

// The team page got bottom padding when its card was fixed; the about page never did, so the footer
// followed the card section with nothing between them and the card sat in a band of white. Measured in
// the browser at 390: card bottom and footer top both at 929 before, 993 after (64px, the same as the
// team page). The case reads the section both cards sit in, so it fails if either page loses it.
describe("the founder card's distance from the footer", () => {
  it("gives the card room above the footer on both pages", () => {
    for (const Page of [OurTeam, About]) {
      const { container, unmount } = render(React.createElement(Page));
      const card = [...container.querySelectorAll("div")].find((el) =>
        /w-\[300px\]/.test(String(el.className)),
      );
      expect(card).toBeTruthy();
      const section = card!.closest("section");
      expect(section).not.toBeNull();
      // The token, not just any bottom padding: a gap of zero is the defect this cut fixes, and
      // `pb-2` is 8px - close enough to look fixed and far enough to be wrong.
      expect(String(section!.className)).toMatch(/\bpb-16\b/);
      unmount();
    }
  });
});
