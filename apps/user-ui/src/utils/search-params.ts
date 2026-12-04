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
