/**
 * @jest-environment jsdom
 */
// Row 1400. The scroll-to-top circle is fixed at bottom-24 right-6 and mounted for every
// user route from MobileBottomNav. On the inbox the composer's send button sits in exactly
// that corner at 1280px and below. The button is not mounted on the inbox; on ordinary
// routes it is still mounted in its original corner.
//
// What this pins: the route match and the mount condition. What it cannot pin: visual
// overlap on a rendered page. The ordinary route was checked in Chrome at 1024, 1280 and
// 1440; the authenticated inbox route could not be rendered in this local setup.
import { render, screen, cleanup } from "@testing-library/react";

let mockPathname: string | null = "/";
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }));

import ScrollToTopButton, {
  hidesScrollToTop,
  SCROLL_TO_TOP_HIDDEN_ROUTES,
  SCROLL_TO_TOP_BAND_PX,
  SCROLL_TO_TOP_BOTTOM_PX,
  SCROLL_TO_TOP_SIZE_PX,
} from "../../apps/user-ui/src/shared/components/homepage/ScrollToTopButton";

afterEach(cleanup);

const mountAt = (pathname: string | null) => {
  mockPathname = pathname;
  Object.defineProperty(window, "scrollY", { value: 500, configurable: true });
  render(<ScrollToTopButton />);
};

describe("where the scroll-to-top button is mounted", () => {
  it.each(["/inbox", "/inbox/", "/inbox/thread-1"])("is not mounted on %s", (pathname) => {
    mountAt(pathname);
    expect(screen.queryByLabelText("Scroll to top")).toBeNull();
  });

  it.each(["/", "/products", "/product/mug", "/cart", "/profile", "/inboxes", "/inbox-old"])(
    "is mounted on ordinary route %s, in its original corner",
    (pathname) => {
      mountAt(pathname);
      const button = screen.getByLabelText("Scroll to top");
      expect(button.className).toContain("fixed bottom-24 right-6");
      expect(String(button.className).split(/\s+/)).toContain("opacity-100");
    },
  );

  it("is mounted when the path is not known yet", () => {
    mountAt(null);
    expect(screen.getByLabelText("Scroll to top")).toBeTruthy();
  });

  it("matches only the inbox path and its slash-delimited descendants", () => {
    expect(SCROLL_TO_TOP_HIDDEN_ROUTES).toEqual(["/inbox"]);
    expect(hidesScrollToTop("/inbox")).toBe(true);
    expect(hidesScrollToTop("/inbox/")).toBe(true);
    expect(hidesScrollToTop("/inbox/thread-1")).toBe(true);
    expect(hidesScrollToTop("/inboxes")).toBe(false);
    expect(hidesScrollToTop("/inbox-old")).toBe(false);
    expect(hidesScrollToTop("/dashboard/inbox")).toBe(false);
    expect(hidesScrollToTop("/")).toBe(false);
  });
});

// The numbers a page needs in order to reserve the corner this control occupies. They are declared
// beside the classes, so a page can reserve the band without repeating them - and they are pinned
// here against the classes they describe, because a constant that drifts from its class is worse
// than no constant: a page would reserve a band the control no longer occupies.
describe("the band the control occupies", () => {
  it("is declared in numbers that match the classes on the button", () => {
    mockPathname = "/";
    Object.defineProperty(window, "scrollY", { value: 500, configurable: true });
    render(<ScrollToTopButton />);
    const classes = String(screen.getByLabelText("Scroll to top").className).split(/\s+/);

    // bottom-24 is 6rem and w-12/h-12 are 3rem, at the 16px root this app sets.
    expect(classes).toContain("bottom-24");
    expect(classes).toContain("w-12");
    expect(classes).toContain("h-12");
    expect(SCROLL_TO_TOP_BOTTOM_PX).toBe(96);
    expect(SCROLL_TO_TOP_SIZE_PX).toBe(48);
    expect(SCROLL_TO_TOP_BAND_PX).toBe(SCROLL_TO_TOP_SIZE_PX + SCROLL_TO_TOP_BOTTOM_PX);
  });
});
