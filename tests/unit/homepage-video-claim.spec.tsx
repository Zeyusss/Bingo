/** @jest-environment jsdom */
// No Bingo page may present a stranger's video as Bingo's own.
//
// Three pages carried the same embed - the home page's handmade section, the about page and the
// team page - each with its own modal and its own play button, all opening the same YouTube
// upload by somebody else: their channel, their ad revenue, and a heading claiming it as the
// "Bingo HandMade collection" on a storefront whose products come from sellers.
//
// Two kinds of case, because each sees something the other cannot.
//
// The source scan is the one that holds the rule: no file under apps/user-ui may name a
// third-party video embed host, whatever the id, whatever the heading, and whether or not the
// player is behind a click. That last part is why it exists - the embed this cut removed sat
// behind `{showVideo && ...}` in all three pages, so it was not in the initial DOM, and a render
// case alone left a restored player green as soon as its copy was reworded. Vimeo is in the
// pattern for the same reason: the rule is "no third-party video host", and YouTube is only how
// we found this one.
//
// The render cases are for what the scan cannot see: that the pages still carry their own copy,
// that the deletion is a removal and not a stub, and that no heading claims somebody else's
// work. They are kept narrow on purpose and they are not what holds the regression.
import fs from "fs";
import path from "path";
import React from "react";
import { render, screen } from "@testing-library/react";

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt }),
}));
jest.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [], isLoading: false }) }));
jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { categories: [] } })) },
}));
jest.mock("../../apps/user-ui/src/shared/components/homepage/BestSellerProduct", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/CategoryGrid", () => ({ __esModule: true, default: () => <section aria-label="Shop categories" /> }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/BrandShowcase", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/HomeSlider", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/Blog", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/NewProducts", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/AboutSection", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/homepage/RecommendedProducts", () => ({ __esModule: true, default: () => null }));

import Home from "../../apps/user-ui/src/app/page";
import About from "../../apps/user-ui/src/app/(routes)/about-us/page";
import OurTeam from "../../apps/user-ui/src/app/(routes)/our-team/page";

// One pattern, used by both cases: two patterns for one rule is how the render check and the
// scan drift apart. It matches the hosts a player can come from - not just the `/embed` path -
// because an embed is a host plus an id in whatever shape the component library chose:
// `react-youtube` names only an id, a thumbnail with a play overlay is an `<img>` on
// `img.youtube.com`, and a bare `vimeo.com/<id>` is a player without the `player.` prefix.
const VIDEO_EMBED =
  /youtube\.com\/(embed|watch|shorts)|youtu\.be\/|youtube-nocookie\.com\/embed|img\.youtube\.com|player\.vimeo\.com|vimeo\.com\/\d|react-youtube|react-player|lite-youtube|videoId\s*=/i;

/** Every way a page could carry a player: an iframe, or any element whose src is one. */
const embedsOn = (container: HTMLElement): string[] =>
  Array.from(container.querySelectorAll("iframe, [src]"))
    .map((node) => node.getAttribute("src") ?? "")
    .filter((src) => VIDEO_EMBED.test(src));

const UI_SOURCE = path.join(__dirname, "../../apps/user-ui/src");

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    // Every source extension, not the two that happen to exist today: a scan whose coverage is a
    // list of extensions is one .jsx away from scanning nothing.
    return /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name) ? [full] : [];
  });

it("no storefront source names a third-party video embed host", () => {
  const walked = sourceFiles(UI_SOURCE);
  // Every other mutation here proves the pattern catches something; this proves the case is
  // running at all. A scan whose file list silently empties passes a universally-quantified
  // assertion, and one character in the extension filter would do exactly that.
  expect(walked.length).toBeGreaterThan(100);
  const offenders = walked.flatMap((file) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line, index) => ({ line, at: `${path.relative(UI_SOURCE, file)}:${index + 1}` }))
      .filter(({ line }) => VIDEO_EMBED.test(line))
      .map(({ at }) => at),
  );
  // The failure message is part of the case. The next person to add a legitimate embed will meet
  // it, and a check that gets deleted is worse than one that was never written - so it says what
  // to do instead, in the output rather than in a comment nobody reads at that moment. It also
  // says that a commented-out embed counts, because this reads source and that is the false
  // positive someone would otherwise switch the case off over.
  if (offenders.length > 0) {
    throw new Error(
      `apps/user-ui names a third-party video embed host at ${offenders.join(", ")}. ` +
        `No Bingo page may play somebody else's video as its own. If Bingo now has a video of its own, ` +
        `narrow VIDEO_EMBED to an allowlist of Bingo's channel and ids - never delete this case. ` +
        `A commented-out embed counts: this scan reads source, not the DOM.`,
    );
  }
});

describe("no Bingo page plays somebody else's video as its own", () => {
  it("home page: keeps the handmade section's copy and carries no embed", async () => {
    const { container } = render(<Home />);
    await screen.findByRole("contentinfo");
    expect(screen.getByRole("heading", { name: "Why Buy Handmade?" })).toBeTruthy();
    expect(container.textContent).toContain("Support independent artisans and small businesses");
    expect(embedsOn(container)).toEqual([]);
    expect(screen.queryByRole("heading", { name: /Bingo HandMade collection/i })).toBeNull();
    expect(container.textContent).not.toContain("How choose HandMade");
  });

  it("about page: keeps its own copy and carries no embed", () => {
    const { container } = render(<About />);
    expect(screen.getByRole("heading", { name: "About Bingo" })).toBeTruthy();
    expect(embedsOn(container)).toEqual([]);
    expect(screen.queryByRole("heading", { name: /Bingo HandMade collection/i })).toBeNull();
    expect(container.textContent).not.toContain("How we start our business");
  });

  it("team page: keeps its own copy and carries no embed", () => {
    const { container } = render(<OurTeam />);
    // The page's own copy is the four team cards. "We love what we do" was the theme's demo
    // section, removed with the rest of it, so this asserts on what the page still says: the
    // people on it, and none of the theme's furniture around them.
    expect(screen.getByRole("heading", { name: "Zeyad Mohamed" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "We love what we do" })).toBeNull();
    expect(container.textContent).not.toContain("SEEMINGLY ELEGANT DESIGN");
    expect(embedsOn(container)).toEqual([]);
    expect(screen.queryByRole("heading", { name: /Bingo HandMade collection/i })).toBeNull();
    expect(container.textContent).not.toContain("How we start our business");
  });
});
