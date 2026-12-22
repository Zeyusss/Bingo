import { DEFAULT_SEARCH_FILTERS, copyDefaultSearchFilters } from "../../apps/user-ui/src/utils/search-params";

/**
 * The defaults are a module constant and `tags` is an array inside it, so a shallow spread hands
 * every consumer that same array: two consumers held one by reference, the Clear All call site and
 * the search bar's own editable `filters` state. Nothing mutates `tags` today - that is why the
 * defect is latent - so the case drives the mutation itself. If the copy stops copying, both the
 * constant and the next copy inherit the push and the assertions red.
 */
describe("copyDefaultSearchFilters", () => {
  it("hands out a tags array that one consumer can mutate without touching the constant or the next", () => {
    const barState = copyDefaultSearchFilters();
    barState.tags.push("mutated-by-the-search-bar");
    expect(DEFAULT_SEARCH_FILTERS.tags).toEqual([]);

    const clearAll = copyDefaultSearchFilters();
    expect(clearAll.tags).toEqual([]);
    expect(clearAll.tags).not.toBe(barState.tags);
  });
});
