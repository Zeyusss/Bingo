// "Has the buyer chosen a filter worth searching for" - one predicate, two callers.
//
// The search bar asks it to decide whether a filter-only change is worth navigating for; the search
// page asks it to decide whether to search at all when it loads. The page had its own version with
// `inStock` in the list, and `inStock` defaults to true and is written into the URL unconditionally, so
// the page's condition was always true and every mount made a search nobody asked for. These cases pin
// the predicate itself, and the page spec beside this one pins that the page uses it.
import { hasChosenFilter } from "../../apps/user-ui/src/utils/search-params";

describe("hasChosenFilter", () => {
  it("says no to the shape a bare /search URL carries", () => {
    // What a visitor who chose nothing has: no query, and the defaults `appendSearchFilters` writes
    // into every URL this app makes. The page searches on arrival regardless - that is the browse
    // page - so this case is about the bar's navigation question, not about the page's.
    expect(
      hasChosenFilter({
        categories: "",
        brand: "",
        minPrice: "",
        maxPrice: "",
        tags: [],
        inStock: true,
        sortBy: "relevance",
      }),
    ).toBe(false);
  });

  it("says no to inStock either way, because it is on every search this app has made", () => {
    // `inStock` cannot answer whether anything was chosen, and a guard built on it always passes -
    // which is what the page's old expression did before it was deleted rather than corrected.
    expect(hasChosenFilter({ inStock: true })).toBe(false);
    expect(hasChosenFilter({ inStock: false })).toBe(false);
  });

  it.each([
    ["categories", { categories: "art" }],
    ["brand", { brand: "acme" }],
    ["minPrice", { minPrice: "100" }],
    ["maxPrice", { maxPrice: "900" }],
    ["tags", { tags: ["lamp"] }],
    ["sortBy", { sortBy: "price-asc" }],
  ])("says yes to %s, which a buyer can only reach by choosing it", (_label, filters) => {
    expect(hasChosenFilter(filters as Record<string, any>)).toBe(true);
  });

  it("treats an empty tag list as no choice", () => {
    expect(hasChosenFilter({ tags: [] })).toBe(false);
  });

  it("treats the default sort as no choice, since it is what the page starts on", () => {
    expect(hasChosenFilter({ sortBy: "relevance" })).toBe(false);
  });
});
