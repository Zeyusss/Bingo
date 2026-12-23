/**
 * @jest-environment jsdom
 */
// The filter sheet loaded its facets with `setFilterData(response.data.filters)`, which replaced the
// complete default set with whatever arrived. Every section is then read through a method that throws
// on an absent one - `.map` on `sortOptions` and `categories`, `.slice` on `tags`, `.max.toString()` on
// `priceRange` - so a thin answer did not render fewer controls, it rendered none: the panel came up
// empty behind its own header while the buyer's applied filters kept narrowing the catalogue. That is
// the harm this file is about, and it is the quiet direction: the page reports a smaller catalogue than
// the shop has, and the control that would have said so is the one that did not render.
//
// The two close cases are a response with no `filters` at all and a `priceRange` that is present but
// malformed. Both assert the same two things, because either one alone can pass while the defect is
// live: the controls render (Min Price, Max Price, the range, Clear All, Apply), and the load applies
// no narrowing of its own (onFiltersChange is not called).
//
// Held here as well: that a well-formed empty list is kept rather than filled in. The endpoint sends
// four sections and no `brands`, and a shop with no tags truthfully has no tags - inventing options for
// it would be a second opinion about the catalogue. `mergeFilterData` is asserted directly for the
// shapes a component case cannot easily reach (NaN, a range whose min is above its max, a section that
// is not a list).
//
// One limit of the dedup case, stated so the next reader does not assume more than it holds: the guard
// compares exact strings, so a selection differing from the shop's label in case or whitespace still renders
// a second row. That is a different guard and not this cut's; this case covers the exact match only, and it
// counts by the label's prefix because that is what a duplicate looks like on screen.
//
// Not held here: that the endpoint always sends what this file expects. It does not today - `brands` is
// in the type and is not sent - and that is a server-side fact, measured at
// apps/product-service/src/controllers/product/search.ts rather than pinned by a case in this file.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

const get = jest.fn();

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: unknown[]) => get(...args),
    post: jest.fn(),
  },
}));

import SearchFiltersModal, {
  mergeFilterData,
} from "../../apps/user-ui/src/shared/components/search/SearchFiltersModal";

const filters = {
  categories: "",
  brand: "",
  minPrice: "",
  maxPrice: "",
  tags: [] as string[],
  inStock: true,
  sortBy: "relevance",
};

const sheet = (over: Record<string, unknown> = {}) => (
  <SearchFiltersModal
    isOpen
    onClose={jest.fn()}
    filters={filters}
    onFiltersChange={jest.fn()}
    onApplyFilters={jest.fn()}
    activeCount={0}
    {...over}
  />
);

/** The controls whose absence is the silent half of the defect. */
const expectThePriceControlsAndTheActions = () => {
  const min = screen.getByLabelText("Min Price") as HTMLInputElement;
  // The range carries aria-labelledby on the same label, so "Max Price" names two controls; this is
  // the number input, and the range is queried by its role below.
  const max = screen.getByLabelText("Max Price", {
    selector: 'input[type="number"]',
  }) as HTMLInputElement;
  const range = screen.getByRole("slider") as HTMLInputElement;
  expect(min).toBeTruthy();
  expect(max).toBeTruthy();
  // The defaults are the ones the sheet opens with: 0 to 1000, the figures the slider and both labels
  // are built from. A malformed range used to put `undefined` on `max` and `NaN` into the buyer's price.
  expect(range.getAttribute("min")).toBe("0");
  expect(range.getAttribute("max")).toBe("1000");
  expect(max.getAttribute("placeholder")).toBe("1000");
  expect(screen.getByText("Clear All")).toBeTruthy();
  expect(screen.getByText("Apply Filters")).toBeTruthy();
};

afterEach(() => {
  get.mockReset();
  cleanup();
});

it("renders the controls from the defaults when the response carries no filters at all", async () => {
  get.mockResolvedValue({ data: {} });
  const onFiltersChange = jest.fn();
  render(sheet({ onFiltersChange }));

  await waitFor(() => expect(get).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeTruthy());

  expectThePriceControlsAndTheActions();
  // The narrowing is the buyer's, not the load's: a thin answer must not apply one on their behalf.
  expect(onFiltersChange).not.toHaveBeenCalled();
});

it("renders the controls from the defaults when priceRange arrives malformed", async () => {
  get.mockResolvedValue({ data: { filters: { priceRange: { min: 0 } } } });
  const onFiltersChange = jest.fn();
  render(sheet({ onFiltersChange }));

  await waitFor(() => expect(get).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeTruthy());

  expectThePriceControlsAndTheActions();
  expect(onFiltersChange).not.toHaveBeenCalled();
});

it("keeps a well-formed empty list as it arrived rather than filling it in", async () => {
  get.mockResolvedValue({
    data: {
      filters: {
        categories: [],
        priceRange: { min: 0, max: 1000, average: 50 },
        tags: [],
        sortOptions: [{ value: "relevance", label: "Most Relevant" }],
      },
    },
  });
  render(sheet());

  await waitFor(() => expect(screen.getByText("Most Relevant")).toBeTruthy());
  // One sort option, and the checkbox that is not a tag: Availability's "In Stock Only". No tag rows.
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
});

describe("a selection whose option the facets do not list", () => {
  it("stays on screen and checked when the whole filters body is empty", async () => {
    get.mockResolvedValue({ data: {} });
    const onFiltersChange = jest.fn();
    render(
      sheet({
        onFiltersChange,
        filters: {
          categories: "books",
          brand: "",
          minPrice: "",
          maxPrice: "",
          tags: ["sale"],
          inStock: true,
          sortBy: "newest",
        },
      }),
    );

    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    const sort = screen.getByRole("radio", { name: "newest" }) as HTMLInputElement;
    expect(sort.checked).toBe(true);
    const category = screen.getByRole("radio", { name: "books" }) as HTMLInputElement;
    expect(category.checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Tags/ }));
    const tag = screen.getByRole("checkbox", { name: "sale" }) as HTMLInputElement;
    expect(tag.checked).toBe(true);
    expect(screen.queryByText("(0)")).toBeNull();
    expect(onFiltersChange).not.toHaveBeenCalled();
  });

  it("does not duplicate an option the facets do list, and keeps the shop's label", async () => {
    get.mockResolvedValue({
      data: {
        filters: {
          categories: [{ name: "Books", value: "books" }],
          priceRange: { min: 0, max: 1000, average: 50 },
          tags: [{ name: "sale", count: 7 }],
          sortOptions: [{ value: "newest", label: "Newest First" }],
        },
      },
    });
    render(
      sheet({
        filters: {
          categories: "books",
          brand: "",
          minPrice: "",
          maxPrice: "",
          tags: ["sale"],
          inStock: true,
          sortBy: "newest",
        },
      }),
    );

    await waitFor(() => expect(screen.getByText("Newest First")).toBeTruthy());
    expect(screen.getAllByRole("radio", { name: "Newest First" })).toHaveLength(1);
    expect(screen.getAllByRole("radio", { name: "Books" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /Tags/ }));
    // Counted by the prefix, not by the label: a synthesised row renders the raw name with no count, so a
    // query for "sale (7)" finds exactly one whether or not the duplicate is there - the case could not see
    // the thing it was named for. A duplicate looks like two rows whose name starts with "sale": the shop's
    // counted label and a bare one. That is what is counted.
    const saleRows = screen.getAllByRole("checkbox", { name: /^sale/ });
    expect(saleRows).toHaveLength(1);
    // And the row that survives is the shop's, with its count - not the synthesised fallback.
    expect(saleRows[0].closest("label")?.textContent).toContain("sale(7)");
  });

  it("puts a selected tag ahead of the fifteen the list shows", async () => {
    get.mockResolvedValue({
      data: {
        filters: {
          categories: [],
          priceRange: { min: 0, max: 1000, average: 50 },
          tags: Array.from({ length: 20 }, (_, i) => ({ name: `tag-${i}`, count: 100 - i })),
          sortOptions: [{ value: "relevance", label: "Most Relevant" }],
        },
      },
    });
    render(
      sheet({
        filters: {
          categories: "",
          brand: "",
          minPrice: "",
          maxPrice: "",
          tags: ["tag-19"],
          inStock: true,
          sortBy: "relevance",
        },
      }),
    );

    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Tags/ }));
    const selected = screen.getByRole("checkbox", { name: "tag-19 (81)" }) as HTMLInputElement;
    expect(selected.checked).toBe(true);
  });
});

describe("mergeFilterData", () => {
  const defaults = {
    categories: [],
    brands: [],
    priceRange: { min: 0, max: 1000, average: 50 },
    tags: [],
    sortOptions: [],
  };

  it("returns the defaults for a body that is absent, null, or not an object", () => {
    expect(mergeFilterData(undefined)).toEqual(defaults);
    expect(mergeFilterData(null)).toEqual(defaults);
    expect(mergeFilterData("filters")).toEqual(defaults);
    expect(mergeFilterData([])).toEqual(defaults);
  });

  it("keeps a section that is the shape this sheet renders", () => {
    const merged = mergeFilterData({
      categories: [{ name: "Books", value: "books" }],
      tags: [{ name: "sale", count: 3 }],
      priceRange: { min: 10, max: 900, average: 455 },
      sortOptions: [{ value: "newest", label: "Newest First" }],
    });
    expect(merged.categories).toEqual([{ name: "Books", value: "books" }]);
    expect(merged.tags).toEqual([{ name: "sale", count: 3 }]);
    expect(merged.priceRange).toEqual({ min: 10, max: 900, average: 455 });
    expect(merged.sortOptions).toEqual([{ value: "newest", label: "Newest First" }]);
  });

  it("falls back to the default range when a figure is not a number, or the range is inverted", () => {
    expect(mergeFilterData({ priceRange: { min: 0, max: NaN, average: 50 } }).priceRange).toEqual(
      defaults.priceRange,
    );
    expect(
      mergeFilterData({ priceRange: { min: "0", max: 1000, average: 50 } as never }).priceRange,
    ).toEqual(defaults.priceRange);
    expect(mergeFilterData({ priceRange: { min: 900, max: 100, average: 500 } }).priceRange).toEqual(
      defaults.priceRange,
    );
  });

  it("falls back to the default list when a section is not a list", () => {
    const merged = mergeFilterData({ categories: "books", tags: null, sortOptions: {} });
    expect(merged.categories).toEqual([]);
    expect(merged.tags).toEqual([]);
    expect(merged.sortOptions).toEqual([]);
  });
});
