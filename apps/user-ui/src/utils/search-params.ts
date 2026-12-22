// Builds the search URL from the filter object. Two things used to go wrong
// here: a boolean false was dropped (so "in stock only" could never be turned
// off), and the same block was copied in three places, so a fix in one never
// reached the others.

export type SearchFilters = {
  categories: string;
  brand: string;
  minPrice: string;
  maxPrice: string;
  tags: string[];
  inStock: boolean;
  sortBy: string;
};

/**
 * The filters a search starts with: the object the drawer opens on and the object Clear All puts back.
 *
 * One definition rather than two literals. `clearAllFilters` rebuilt this shape by hand, and when
 * `brand` was added to the type the clear kept not sending it, so Clear All left `brand` undefined
 * where the drawer opens with `""`. Nothing read the difference - `appendSearchFilters` skips a falsy
 * brand and `countFiltersDiffering` treats undefined and `""` alike - which is exactly why it went
 * unnoticed, and why the next key added to this object would have been dropped the same way with no
 * case to catch it. Two literals cannot be kept in step by review; one object cannot drift from
 * itself.
 */
export const DEFAULT_SEARCH_FILTERS: SearchFilters = {
  categories: "",
  brand: "",
  minPrice: "",
  maxPrice: "",
  tags: [],
  inStock: true,
  sortBy: "relevance",
};

/**
 * A copy of the defaults that a caller may keep and change.
 *
 * `DEFAULT_SEARCH_FILTERS` is a module constant and `tags` is an array inside it, so a shallow
 * spread hands every consumer the same array by reference. Nothing mutates it today, which is why
 * this is latent rather than live - and why it would go unnoticed until the day something sorted or
 * pushed into a consumer's `tags` and every later Clear All started from the mutated one. The
 * arrays are copied here so that cannot happen.
 */
export const copyDefaultSearchFilters = (): SearchFilters => ({
  ...DEFAULT_SEARCH_FILTERS,
  tags: [...DEFAULT_SEARCH_FILTERS.tags],
});

/**
 * The filters an address carries, as the object the page and both drawers pass around.
 *
 * The inverse of `appendSearchFilters`, and the reason the address can be the source of truth: the
 * page reads the search off the URL instead of off state that some handlers update and others do not.
 * `inStock` defaults to true, which is what `appendSearchFilters` writes into every URL this app
 * makes, so an address that omits it means "in stock only" rather than "unknown".
 */
export const filtersFromSearchParams = (params: {
  get: (key: string) => string | null;
}): SearchFilters => ({
  categories: params.get("categories") || "",
  brand: params.get("brand") || "",
  minPrice: params.get("minPrice") || "",
  maxPrice: params.get("maxPrice") || "",
  tags: (params.get("tags") || "").split(",").filter(Boolean),
  inStock: params.get("inStock") !== "false",
  sortBy: params.get("sortBy") || "relevance",
});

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
/**
 * Whether the buyer changed a filter from the state the page opened in.
 *
 * This is the page's Apply question, and it is a different question from `hasChosenFilter`, which the
 * bar asks. The bar wants to know whether a filter is worth a navigation on its own, so its predicate
 * deliberately ignores `inStock` - that defaults to true, and a guard built on a value that is always
 * present would always pass. Apply wants to know whether pressing it would do anything at all, and
 * unticking "in stock only" is something the buyer did even though the bar's predicate does not count
 * it. Asking the bar's question here made that untick a no-op: the modal closed, the URL never moved,
 * and the filter the buyer set never reached the page.
 *
 * The comparison is against the state the page opened in rather than against the last search, because
 * arriving at `?inStock=false` and pressing Apply without touching anything is still nothing changed.
 */
export const countFiltersDiffering = <T extends object>(filters: T, openedWith: T): number =>
  (Object.keys(openedWith) as (keyof T)[]).filter((key) => {
    const next = filters[key];
    const base = openedWith[key];
    // A list compares by its contents: `[]` and `[]` are the same choice, two different arrays.
    if (Array.isArray(next) || Array.isArray(base)) {
      return JSON.stringify(next ?? []) !== JSON.stringify(base ?? []);
    }
    return (next ?? "") !== (base ?? "");
  }).length;

/**
 * What the current search carries, as a number: the filters a request would be built from.
 *
 * This is the page's question, not the drawer's. The "Active" pill on the Filters button and the row
 * of removable chips beneath it are both about the search on screen, so both use this - a filter is
 * applied when it is set to something other than its default, and `inStock: false` is a filter the
 * buyer set even though it is falsy. The drawer's badge asks the other question, `countFiltersDiffering`,
 * which is about what pressing Apply would do.
 *
 * The two coincide today only because nothing hydrates `filters` from the URL. The moment the page
 * hydrates from `?inStock=false` they must diverge - the pill saying a filter is applied while the
 * badge says nothing has changed - and one shared function could only keep them "agreeing" by making
 * one of them wrong.
 */
export const countFiltersApplied = (filters: Record<string, any> = {}): number => {
  let count = 0;
  if (filters.categories && filters.categories !== "All") count++;
  if (filters.brand) count++;
  if (filters.minPrice || filters.maxPrice) count++;
  if (Array.isArray(filters.tags) && filters.tags.length > 0) count++;
  // A boolean `false` is a choice: the buyer asked for out-of-stock items to be included.
  if (filters.inStock === false) count++;
  if (filters.sortBy && filters.sortBy !== "relevance") count++;
  return count;
};

/**
 * The same question as a boolean, because two callers ask it: Apply decides whether to act on a
 * change, and a drawer's badge counts the changes Apply would act on. One implementation, so a badge
 * cannot disagree with the button beside it - which is exactly what the header drawer did when its
 * badge counted `inStock` while the guard it applied ignored `inStock`.
 */
export const filtersDifferFromDefaults = <T extends object>(filters: T, openedWith: T): boolean =>
  countFiltersDiffering(filters, openedWith) > 0;

export const hasChosenFilter = (filters: Record<string, any> = {}): boolean =>
  Boolean(
    filters.categories ||
      filters.brand ||
      filters.minPrice ||
      filters.maxPrice ||
      (Array.isArray(filters.tags) && filters.tags.length > 0) ||
      (filters.sortBy && filters.sortBy !== "relevance"),
  );
