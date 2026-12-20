/**
 * @jest-environment jsdom
 */
// Clear All puts back the object the sheet opens on, and this case holds the two together by their
// KEYS.
//
// The defect it exists for: `clearAllFilters` rebuilt the filter shape from its own literal, so when
// `brand` was added to `SearchFilters` the clear kept not sending it and Clear All left `brand`
// undefined where the sheet opens with `""`. Nothing read the difference, which is why it survived -
// `appendSearchFilters` skips a falsy brand and `countFiltersDiffering` maps undefined and "" to the
// same value - and the next key added to that object would have been dropped the same way.
//
// So the assertion is a key set and not a list of keys typed out here: a case that names the keys it
// expects is the same defect one level up, and would have passed over the `brand` gap by simply not
// naming `brand`. The expected side is the object the sheet opens with, read from the module; the
// actual side is whatever the clear hands back.
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

const get = jest.fn(async (..._args: any[]) => ({ data: { filters: {} } }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  // The args are forwarded as a tuple rather than spread from `any[]`: `get(...args)` with a plain
  // array is TS2556 under the specs config, and this file is checked by the compiler as well as run
  // by jest.
  default: { get: (...args: [any]) => get(...args), post: jest.fn() },
}));

import SearchFiltersModal from "../../apps/user-ui/src/shared/components/search/SearchFiltersModal";
import { DEFAULT_SEARCH_FILTERS } from "../../apps/user-ui/src/utils/search-params";

afterEach(cleanup);

const openSheet = () => {
  const onFiltersChange = jest.fn();
  render(
    <SearchFiltersModal
      isOpen
      onClose={jest.fn()}
      // The sheet opens on this object, and every key of it carries a value a person chose - so the
      // filters it is handed are the same SHAPE the default defines, with different contents.
      filters={{ ...DEFAULT_SEARCH_FILTERS, brand: "pottery-co", categories: "pottery", inStock: false }}
      onFiltersChange={onFiltersChange}
      onApplyFilters={jest.fn()}
      activeCount={3}
    />,
  );
  return { onFiltersChange };
};

describe("Clear All and the object the sheet opens on", () => {
  it("puts back every key the sheet opens with, not the ones a literal happened to remember", () => {
    const { onFiltersChange } = openSheet();

    fireEvent.click(screen.getByText("Clear All"));

    expect(onFiltersChange).toHaveBeenCalledTimes(1);
    const cleared = onFiltersChange.mock.calls[0][0];
    // Keys, sorted, on both sides: the clear must carry every key of the default object. If a key is
    // added to the default and the clear goes back to rebuilding the shape itself, this fails on that
    // key rather than on a value nobody reads.
    expect(Object.keys(cleared).sort()).toEqual(Object.keys(DEFAULT_SEARCH_FILTERS).sort());
    // And the instance the row was filed for: a cleared brand is the empty string, which is what the
    // sheet opens with, rather than the undefined the hand-built object left behind.
    expect(cleared.brand).toBe("");
  });

  it("hands back the defaults themselves, so Clear All means what the sheet opens on", () => {
    const { onFiltersChange } = openSheet();

    fireEvent.click(screen.getByText("Clear All"));

    // Not only the keys: the cleared object has to be the opening state, or Clear All would leave a
    // filter on while claiming to have cleared it.
    expect(onFiltersChange.mock.calls[0][0]).toEqual(DEFAULT_SEARCH_FILTERS);
  });
});
