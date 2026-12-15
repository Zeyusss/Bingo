// Builds the search URL from the filter object. Two things used to go wrong
// here: a boolean false was dropped (so "in stock only" could never be turned
// off), and the same block was copied in three places, so a fix in one never
// reached the others.

export const appendSearchFilters = <T extends object>(
  params: URLSearchParams,
  filters: T,
): URLSearchParams => {
  Object.entries(filters as Record<string, unknown>).forEach(([key, value]) => {
    // false is a choice, not an absence: "in stock only" turned off.
    if (typeof value === "boolean") {
      params.set(key, value.toString());
      return;
    }
    if (!value || value === "" || value === "relevance") return;
    if (Array.isArray(value)) {
      if (value.length > 0) params.set(key, value.join(","));
      return;
    }
    params.set(key, String(value));
  });
  return params;
};

/**
 * Whether the buyer chose a filter worth searching for on its own.
 *
 * One predicate, because two callers ask this question and they must not answer it differently: the
 * search bar, which decides whether a filter-only change is worth navigating for, and the search page,
 * which decides whether to search at all when it loads. The page used to write its own version with
 * `inStock` in it, and `inStock` defaults to true - so the guard was always true and the page searched
 * on every mount. That is the same mistake #1770's body describes for the bar's guard: a check that
 * always passes, which looks like a fix and is not one.
 *
 * `inStock` is deliberately not here: `appendSearchFilters` writes booleans into the URL
 * unconditionally, so it is present on every search this app has ever made and cannot answer whether
 * anything was chosen. A buyer who turns "in stock only" off reaches this by unchecking it inside a
 * search, not by arriving at a URL that carries nothing else.
 */
export const hasChosenFilter = (filters: Record<string, any> = {}): boolean =>
  Boolean(
    filters.categories ||
      filters.brand ||
      filters.minPrice ||
      filters.maxPrice ||
      (Array.isArray(filters.tags) && filters.tags.length > 0) ||
      (filters.sortBy && filters.sortBy !== "relevance"),
  );
