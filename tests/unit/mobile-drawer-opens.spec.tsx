/**
 * @jest-environment jsdom
 */
// At 390 the drawer never opened. The verifier measured the panel in the DOM with `-translate-x-full`
// and a rect of x=-280 at 200ms, 1s and 3s after the tap, so on a phone there was no way into the
// catalogue's navigation at all beyond the bottom bar.
//
// Two things were true at once and only one of them is visible in a frame. The component's own state
// does flip on a click - that is the first case below, and it means "a state that was never set" is
// not the explanation. What the code did allow is a header that slides off the top on any downward
// scroll: the bar is `fixed` with `-translate-y-full` in that state, so the only button that opens the
// drawer is off-screen the moment a reader scrolls a listing. A tap at the icon's coordinates then
// lands on the page, the state never flips, and the panel sits at -280 exactly as measured.
//
// So: the bar stays, the panel opens on a click, and every destination in it is a route that exists.
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { categories: [] } })), post: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/products",
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: null }) }));
jest.mock("apps/user-ui/src/shared/components/homepage/TopBar", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/widgets/CategoryBar", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/widgets/MobileBottomNav", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/notifications/NotificationDropdown", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/profile/UserProfileDropdown", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/styles/root.css", () => ({}));

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import React from "react";
import { render, fireEvent, screen, within } from "@testing-library/react";
import Header from "../../apps/user-ui/src/shared/widgets/Header";

const APP = join(__dirname, "../..", "apps/user-ui/src/app");
// Located by the layer it declares, not by a class that styles it: this spec is about whether the
// drawer opens, and it went red when a layering change moved the panel's z-index from a Tailwind
// class onto `style`. `data-layer` names the surface, so no styling change can move it again.
const drawer = (container: HTMLElement) =>
  container.querySelector('[data-layer="drawer"]') as HTMLElement | null;

it("opens the panel when the menu button is clicked", () => {
  const { container } = render(React.createElement(Header));
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("-translate-x-full");
  const menu = screen.getByLabelText("Open menu");
  expect(menu).not.toBeNull();
  fireEvent.click(menu);
  // The class the frame never saw: the panel is on the page, not parked off the left edge.
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("translate-x-0");
  expect(drawer(container)!.className).not.toContain("-translate-x-full");
});

it("is opened by a real button with a name, not a bare icon", () => {
  const { container, getByLabelText } = render(React.createElement(Header));
  const toggle = getByLabelText("Open menu");

  // A bare <Menu> with an onClick is pointer-only - no tab stop, and nothing for a screen reader to
  // announce - so the drawer could not be opened without a thumb. The exit got the same treatment;
  // this is the way in, and the containment case on the other side pins the way out.
  expect(toggle.tagName).toBe("BUTTON");
  expect(toggle.getAttribute("type")).toBe("button");
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("-translate-x-full");

  fireEvent.click(toggle);

  expect(String(drawer(container)!.className).split(/\s+/)).toContain("translate-x-0");
});

it("closes it again from the panel's own close control", () => {
  const { container } = render(React.createElement(Header));
  fireEvent.click(screen.getByLabelText("Open menu"));
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("translate-x-0");
  const close = within(drawer(container)!).getByLabelText("Close menu");
  expect(close).not.toBeNull();
  fireEvent.click(close);
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("-translate-x-full");
});

it("keeps the mobile bar on screen after a downward scroll", () => {
  // The bar used to translate to -100% on any downward scroll. On a phone it is the only control
  // that opens the drawer, so that state is the state where the drawer is unreachable.
  const { container } = render(React.createElement(Header));
  const bar = container.querySelector('[data-testid="mobile-bar"]') as HTMLElement | null;
  expect(bar).toBeTruthy();
  const before = bar!.className;
  Object.defineProperty(window, "scrollY", { value: 600, configurable: true });
  fireEvent.scroll(window);
  fireEvent.scroll(window);
  expect(bar!.className).toBe(before);
  expect(bar!.className).not.toContain("-translate-y-full");
});

it("gives the way out of the drawer a square target the row cannot squash", () => {
  // The class string was right and the render was not. At 390 the control rendered 30.84 x 40: the
  // row's input had `w-full` as its basis, which over-subscribes 248px of content, and every child
  // was shrinkable, so the overflow came off all three - the search icon 18 -> 13.88 and the close
  // control 40 -> 30.84, which turned its round hover disc into a tall oval. The fix is at the row:
  // both icons `shrink-0`, the input `min-w-0 flex-1`.
  //
  // jsdom does not lay out, so this holds the rule that produced the pixels rather than the pixels:
  // a stated square box, and the row's flexibility assigned to the one child that can absorb it.
  // The measurement itself is the check, taken at 390 on a production build.
  render(React.createElement(Header));
  fireEvent.click(screen.getByLabelText("Open menu"));

  const close = screen.getByLabelText("Close menu");
  // `getAttribute`, not `className`: an SVG element's className is an SVGAnimatedString.
  const classes = (element: Element) =>
    String(element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  const side = (element: Element, prefix: "h" | "w") => {
    const token = classes(element).find((name) => new RegExp(`^${prefix}-\\d+$`).test(name));
    return token ? Number(token.split("-")[1]) : null;
  };

  // Square: the height it states and the width it states are the same number.
  expect(side(close, "h")).not.toBeNull();
  expect(side(close, "w")).toBe(side(close, "h"));
  // And the number has to clear the touch bar, which is 44 - `h-11`. The control stopped at `h-10`
  // (40) once already, which is square and is the hamburger's own size rather than a target a
  // thumb can hit, so "still square" is not enough to hold this: a regression to 10 fails here.
  expect(side(close, "h")).toBeGreaterThanOrEqual(11);
  // The glyph stays 18 inside the box, so growing the target did not grow the icon.
  expect(close.querySelector("svg")?.getAttribute("width")).toBe("18");
  // And a stated box that may shrink is not a box - this is the property the render disproved.
  expect(classes(close)).toContain("shrink-0");

  const row = close.parentElement!;
  const searchIcon = row.querySelector('[data-icon="search"]')!;
  expect(searchIcon).not.toBeNull();
  expect(classes(searchIcon)).toContain("shrink-0");
  const input = row.querySelector("input")!;
  expect(classes(input)).toContain("min-w-0");
  expect(classes(input)).toContain("flex-1");
});

it("keeps a closed panel out of the page, not just off its edge", () => {
  const { container } = render(React.createElement(Header));
  // Off-canvas still takes focus and is still announced; `invisible` and aria-hidden are what stop
  // that. And with nothing open there is no backdrop over the page.
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("invisible");
  expect(drawer(container)!.getAttribute("aria-hidden")).toBe("true");
  // The backdrop is the surface that must not be on the page while the drawer is closed. Asked by
  // its layer rather than by the old z-index class, which a layering change would silently satisfy.
  expect(container.querySelector('[data-layer="drawer-backdrop"]')).toBeNull();
});

it("points every drawer destination at a route that exists", () => {
  const source = readFileSync(join(__dirname, "../../apps/user-ui/src/shared/widgets/SidebarMobile.tsx"), "utf8");
  const paths = Array.from(source.matchAll(/path:\s*"(\/[^"]*)"/g)).map((match) => match[1]);
  expect(paths.length).toBeGreaterThan(3);
  const missing = paths.filter((path) => {
    if (path === "/") return !existsSync(join(APP, "page.tsx"));
    return !existsSync(join(APP, "(routes)", path.replace(/^\//, ""), "page.tsx"));
  });
  expect(missing).toEqual([]);
  // The four the drawer used to carry: /about was the real page under another name, the other
  // three were never pages at all.
  expect(paths).not.toContain("/about");
  expect(paths).not.toContain("/demos");
  expect(paths).not.toContain("/showrooms");
  expect(paths).not.toContain("/gift-cards");
});

// The backdrop and Escape, which are the two ways out that are not a target the width of a thumb.
// Both directions are pinned: a backdrop that never renders and a backdrop whose tap does nothing
// are different defects, and a tap case alone cannot see the first one.
it("draws a backdrop while the drawer is open, and not while it is closed", () => {
  const { container } = render(React.createElement(Header));
  const backdrop = () =>
    container.querySelector('[data-layer="drawer-backdrop"]') as HTMLElement | null;

  expect(backdrop()).toBeNull();
  fireEvent.click(screen.getByLabelText("Open menu"));
  expect(backdrop()).not.toBeNull();
});

it("closes the drawer when the backdrop is tapped", () => {
  const { container } = render(React.createElement(Header));
  fireEvent.click(screen.getByLabelText("Open menu"));
  const backdrop = container.querySelector('[data-layer="drawer-backdrop"]') as HTMLElement;
  expect(backdrop).not.toBeNull();

  fireEvent.click(backdrop);
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("-translate-x-full");
});

it("closes the drawer on Escape, the same way the filter panels do", () => {
  const { container } = render(React.createElement(Header));
  fireEvent.click(screen.getByLabelText("Open menu"));
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("translate-x-0");

  fireEvent.keyDown(document, { key: "Escape" });
  expect(String(drawer(container)!.className).split(/\s+/)).toContain("-translate-x-full");
});

// The two properties the Escape listener has today and nothing would notice going: it only listens
// while the drawer is open, and a re-render leaves one listener rather than two.
it("installs no Escape listener while the drawer is closed", () => {
  // The listener is installed inside `if (isOpen)`, so a closed drawer adds nothing to document.
  // Asserting the state after an Escape press cannot see the difference - onClose sets false on an
  // already-false state - so the case has to count the listener rather than watch for a symptom.
  const addSpy = jest.spyOn(document, "addEventListener");
  try {
    render(React.createElement(Header));
    const keydownAdds = addSpy.mock.calls.filter(([type]) => type === "keydown").length;
    expect(keydownAdds).toBe(0);
  } finally {
    addSpy.mockRestore();
  }
});

it("installs one listener for the open panel and takes it away again, so re-renders do not pile them up", () => {
  // The assertion changed with the mechanism it was counting, and the property it names did not.
  // The drawer's listener now comes from `useEscapeToClose`, which reads `onClose` through a ref
  // rather than listing it as a dependency, so a re-render does not detach and re-attach it. The
  // old shape - `removed === added` after three re-renders - counted that churn as the proof of no
  // pile-up, and under the hook it reads zero removals because there is nothing to remove. What
  // the case is about is one listener for one open panel and none left behind, which is what it
  // now measures: exactly one install across three re-renders, and a removal when the panel goes.
  const addSpy = jest.spyOn(document, "addEventListener");
  const removeSpy = jest.spyOn(document, "removeEventListener");
  try {
    const { rerender, unmount } = render(React.createElement(Header));
    fireEvent.click(screen.getByLabelText("Open menu"));
    rerender(React.createElement(Header));
    rerender(React.createElement(Header));
    rerender(React.createElement(Header));

    const added = addSpy.mock.calls.filter(([type]) => type === "keydown").length;
    expect(added).toBe(1);

    unmount();
    const removed = removeSpy.mock.calls.filter(([type]) => type === "keydown").length;
    // Every install has a matching cleanup: a leaked listener fires onClose after unmount.
    expect(removed).toBe(added);
  } finally {
    addSpy.mockRestore();
    removeSpy.mockRestore();
  }
});
