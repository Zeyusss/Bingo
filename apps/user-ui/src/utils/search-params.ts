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
 * Whether the buyer changed a filter from the state the page opened in.
 *
 * This is a different question from `hasChosenFilter`, which the bar asks, and the two must not be
 * collapsed back into one. The bar wants to know whether a filter is worth a navigation on its own,
 * and its predicate deliberately ignores `inStock` because that defaults to true - a guard built on
 * a value that is always present would always pass. The page's modal wants to know whether Apply
 * would do anything at all, and unticking "in stock only" is something the buyer did, even though
 * the bar's predicate does not count it. Sharing one predicate for both questions is how the page
 * stopped browsing in #1871 and, in the other direction, how unticking in-stock stopped reaching
 * the page at all: each caller asks its own question, against the defaults it actually has.
 */
export const filtersDifferFromDefaults = <T extends object>(filters: T, openedWith: T): boolean =>
  (Object.keys(openedWith) as (keyof T)[]).some((key) => {
    const next = filters[key];
    const base = openedWith[key];
    // A list compares by its contents: `[]` and `[]` are the same choice, two different arrays.
    if (Array.isArray(next) || Array.isArray(base)) {
      return JSON.stringify(next ?? []) !== JSON.stringify(base ?? []);
    }
    return (next ?? "") !== (base ?? "");
  });

/**
 * Whether there is anything in the filters to send the server.
 *
 * The third question, and the third name. `hasChosenFilter` asks whether a filter is worth a
 * navigation on its own; `filtersDifferFromDefaults` asks whether the buyer changed anything since
 * arriving; this asks whether a request has anything in it. A boolean `false` is an answer here and
 * not an absence - a buyer who unticked "in stock only" is asking for out-of-stock items to be
 * included, and the server cannot know that from a request that omits the field. The page's fetch
 * condition tested truthiness instead, so a URL whose only filter was `inStock=false` never sent a
 * search at all and the buyer saw an empty page for a filter they had set.
 */
export const hasFiltersToSend = <T extends object>(filters: T = {} as T): boolean =>
  Object.values(filters).some((value) => {
    if (Array.isArray(value)) return value.length > 0;
    if (value === undefined || value === null || value === "") return false;
    // `relevance` is the default ordering, so it asks for nothing.
    return value !== "relevance";
  });
