/**
 * @jest-environment jsdom
 */
// The catalogue filter panel was 500px wide inside a 390px viewport. A panel wider than the screen
// covers the whole screen, so its own Close button sat past the right edge and the inset-0 backdrop
// underneath it had no strip left to tap: on a phone this panel had no exit on screen at all. It
// still closed on Escape, which is how it stayed invisible - the panel looked correct in every
// desktop frame, and the only person who could not leave it was the one holding the phone.
//
// jsdom does not lay out, so nothing here measures a pixel. The geometry was measured in a browser
// at 390 and those frames are in the PR. What a unit case can hold is the rule that fixes it: a
// fixed width with no cap against the viewport is exactly the shape that produced the dead end, so
// the cap is asserted per panel and deleting it reds here.
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/products",
}));

import React from "react";
import { render, fireEvent } from "@testing-library/react";
import FilterSidebar from "../../apps/user-ui/src/shared/components/filters/FilterSidebar";
import ShopFilterSidebar from "../../apps/user-ui/src/shared/components/filters/ShopFilterSidebar";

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

// The desktop width each panel keeps, and the name its close control answers to.
const panels: Array<[string, (onClose: () => void) => React.ReactElement, string, string, string]> = [
  [
    "the catalogue filter sidebar",
    (onClose) => <FilterSidebar {...(catalogueProps as any)} onClose={onClose} />,
    "catalogue-filter-panel",
    "w-[500px]",
    "Close filters",
  ],
  [
    "the shop filter sidebar",
    (onClose) => <ShopFilterSidebar {...(shopProps as any)} onClose={onClose} />,
    "shop-filter-panel",
    "w-80",
    "Close shop filters",
  ],
];

describe.each(panels)("%s", (_name, build, testId, desktopWidth, closeName) => {
  it("caps its width against the viewport, so the panel cannot cover the whole phone", () => {
    const { getByTestId } = render(build(noop));
    const panel = getByTestId(testId);

    // The width where there is room for it, unchanged.
    expect(panel.className).toContain(desktopWidth);
    // The cap that keeps a strip of backdrop, and the close control, on screen at 390.
    expect(panel.className).toContain("max-w-[85vw]");
  });

  it("keeps a named close control inside the panel", () => {
    const { getByTestId, getByLabelText } = render(build(noop));
    const panel = getByTestId(testId);
    const close = getByLabelText(closeName);

    // Inside the panel, not a sibling: a control rendered beside an off-canvas panel is off canvas
    // with it.
    expect(panel.contains(close)).toBe(true);
  });
});

it("closes the catalogue panel on a tap on the backdrop it now leaves exposed", () => {
  const onClose = jest.fn();
  const { container } = render(<FilterSidebar {...(catalogueProps as any)} onClose={onClose} />);
  const backdrop = container.querySelector('[class*="bg-black"]') as HTMLElement;
  expect(backdrop).not.toBeNull();

  fireEvent.click(backdrop);

  expect(onClose).toHaveBeenCalledTimes(1);
});
