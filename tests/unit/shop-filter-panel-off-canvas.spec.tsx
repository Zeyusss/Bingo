/**
 * @jest-environment jsdom
 */
// The shop filter panel is parked off canvas with a transform, not unmounted: it has to slide rather
// than appear. A transform moves a panel off screen without taking it out of the page, so everything
// inside it stayed in the tab order and stayed in the accessibility tree - a keyboard user tabbed
// into controls they could not see, and a screen reader read them out.
//
// Two attributes are the fix and they do different jobs, which is why both are held here:
// `visibility: hidden` (the `invisible` utility) takes the subtree out of the tab order, and
// `aria-hidden` bound to the closed state takes it out of the accessibility tree. Asserting only the
// class would leave the tree open, and asserting only the attribute would leave it tabbable - which
// is the arrangement browsers warn about when a descendant keeps focus.
//
// The open-state cases are the other half and they are not decoration: the close control was named
// in #1804 so a keyboard user can leave the panel, and a fix that hid it while the panel was open
// would pass every closed-state assertion here.
import { render, screen, cleanup } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/shops",
}));

import ShopFilterSidebar from "../../apps/user-ui/src/shared/components/filters/ShopFilterSidebar";

const noop = () => {};

const props = {
  onClose: noop,
  shopSearch: "",
  setShopSearch: noop,
  selectedCategories: [],
  toggleCategory: noop,
  selectedCountries: [],
  toggleCountry: noop,
  categories: [],
  countries: [],
  minRating: 0,
  setMinRating: noop,
  sortBy: "newest",
  setSortBy: noop,
  setPage: noop,
};

const mount = (isOpen: boolean) =>
  render(<ShopFilterSidebar {...(props as any)} isOpen={isOpen} />);

const panel = () => screen.getByTestId("shop-filter-panel");

afterEach(cleanup);

it("keeps the panel mounted while it is closed, which is why the off-canvas state needs handling", () => {
  mount(false);

  // The row's premise, pinned rather than assumed: an unmounted panel would have nothing to fix,
  // and a fix that unmounted it would lose the slide this panel is built around.
  expect(panel()).toBeTruthy();
  expect(String(panel().className).split(/\s+/)).toContain("-translate-x-full");
});

it("takes the closed panel out of the tab order and out of the accessibility tree", () => {
  mount(false);

  // Out of the tab order: `visibility: hidden` is what stops Tab reaching a control that is off
  // screen. The transform alone leaves it reachable.
  expect(String(panel().className).split(/\s+/)).toContain("invisible");

  // Out of the tree: by role, so this asks what a screen reader would be given rather than which
  // attribute is present. A hidden subtree is not a match unless `hidden: true` is asked for.
  expect(panel().getAttribute("aria-hidden")).toBe("true");
  expect(screen.queryByRole("button", { name: "Close shop filters" })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("keeps visibility through the close slide, and flips it immediately on open", () => {
  // The panel slides on the transform, and visibility is the half that takes it out of the tab
  // order. Flipping both in the same commit runs the 300ms slide on an element that is already
  // invisible - a panel that slides in and vanishes out - so the delay belongs to visibility and
  // to nothing else: the transform has to start at once in both directions.
  mount(false);
  const closed = panel().style;
  expect(closed.transitionProperty).toBe("transform, visibility");
  expect(closed.transitionDuration).toBe("300ms");
  expect(closed.transitionDelay).toBe("0s, 300ms");

  cleanup();
  mount(true);

  const open = panel().style;
  expect(open.transitionProperty).toBe("transform, visibility");
  // Immediate, because a panel that waited 300ms to become visible would start its slide unseen.
  expect(open.transitionDelay).toBe("0s, 0s");
});

it("puts the panel and its close control back when it is open", () => {
  mount(true);

  expect(String(panel().className).split(/\s+/)).toContain("translate-x-0");
  expect(panel().className).not.toContain("invisible");

  // The control #1804 named, still reachable while the panel is open - the state that cut fixed.
  // Asked by role rather than by attribute, so an `aria-hidden` left on statically fails here even
  // though the attribute would look right on the closed panel.
  expect(screen.getByRole("button", { name: "Close shop filters" })).toBeTruthy();
  expect(screen.getByRole("textbox")).toBeTruthy();
});
