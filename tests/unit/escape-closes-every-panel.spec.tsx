/**
 * @jest-environment jsdom
 */
// Escape closes each of the three off-canvas panels, and keeps closing them after the effect that
// used to hold the listener was lifted into one hook.
//
// The three panels - the catalogue filter, the shop filter and the mobile drawer - each grew their
// own copy of the same keydown listener, and none of the copies was pinned: a panel that stops
// answering Escape still closes on the backdrop, so a frame never shows the difference. These cases
// are per panel rather than one shared assertion, because the thing that can regress is a panel
// failing to call the hook at all, and a shared assertion over one panel would stay green.
//
// Each case does two things, in the shape a keyboard user does them: the keydown is dispatched on
// an element INSIDE the panel, so it reaches the document listener the way a real keypress does,
// and the panel is then unmounted and the same key is pressed again, which must call nothing.
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/products",
}));

import React from "react";
import { render, fireEvent } from "@testing-library/react";
import FilterSidebar from "../../apps/user-ui/src/shared/components/filters/FilterSidebar";
import ShopFilterSidebar from "../../apps/user-ui/src/shared/components/filters/ShopFilterSidebar";
import SidebarMobile from "../../apps/user-ui/src/shared/widgets/SidebarMobile";

const noop = () => {};

const catalogueProps = {
  isOpen: true,
  onClose: noop,
  productSearch: "",
  setProductSearch: noop,
  tempPriceRange: [0, 1000],
  setTempPriceRange: noop,
  priceRange: [0, 1000],
  setPriceRange: noop,
  priceCeiling: 1000,
  setPage: noop,
  categorySearch: "",
  setCategorySearch: noop,
  filteredCategories: ["Clothing"],
  selectedCategories: [],
  toggleCategory: noop,
  isLoading: false,
  colorSearch: "",
  setColorSearch: noop,
  filteredColors: [],
  selectedColors: [],
  toggleColor: noop,
  sizes: ["M"],
  selectedSizes: [],
  toggleSize: noop,
  selectedStatus: [],
  toggleStatus: noop,
};

const shopProps = {
  isOpen: true,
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

// What each panel is, its root, and the name its own close control answers to.
//
// Pressing the key on the panel root is what a keyboard user does - the focused element is inside
// the panel - but it is NOT what makes these cases mean "the panel". The listener is on `document`,
// so a keydown dispatched on any node bubbles up to it, including on the backdrop: move a testid
// onto the backdrop and every Escape case below still passes. That is why the first case is a
// containment check. A backdrop contains no close control, so it is the one that fails when the id
// stops naming the panel.
const panels: Array<[string, (onClose: () => void) => React.ReactElement, string, string]> = [
  ["the catalogue filter sidebar", (onClose) => <FilterSidebar {...(catalogueProps as any)} onClose={onClose} />, "catalogue-filter-panel", "Close filters"],
  ["the shop filter sidebar", (onClose) => <ShopFilterSidebar {...(shopProps as any)} onClose={onClose} />, "shop-filter-panel", "Close shop filters"],
  ["the mobile drawer", (onClose) => <SidebarMobile isOpen onClose={onClose} />, "mobile-drawer-panel", "Close menu"],
];

describe.each(panels)("%s", (_name, build, testId, closeName) => {
  it("is the node the testid names, so the keys below are pressed on the panel and not on the backdrop", () => {
    const { getByTestId, getByLabelText } = render(build(noop));
    const panel = getByTestId(testId);
    const close = getByLabelText(closeName);

    // Inside the panel, not a sibling of it: a close control rendered beside an off-canvas panel is
    // off canvas with it, and a panel root is the only thing that contains one.
    expect(panel.contains(close)).toBe(true);
  });

  it("closes on Escape pressed inside it, exactly once", () => {
    const onClose = jest.fn();
    const { container } = render(build(onClose));
    const inside = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement;
    expect(inside).not.toBeNull();

    fireEvent.keyDown(inside, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores every other key", () => {
    const onClose = jest.fn();
    const { container } = render(build(onClose));
    const inside = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement;

    fireEvent.keyDown(inside, { key: "Enter" });
    fireEvent.keyDown(inside, { key: "a" });

    expect(onClose).not.toHaveBeenCalled();
  });

  it("stops listening once it is unmounted", () => {
    const onClose = jest.fn();
    const { container, unmount } = render(build(onClose));
    const inside = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement;
    fireEvent.keyDown(inside, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it("attaches nothing while the panel is closed", () => {
  const onClose = jest.fn();
  const { container } = render(<SidebarMobile isOpen={false} onClose={onClose} />);
  fireEvent.keyDown(container, { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();
});
