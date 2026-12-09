// Whether two query strings describe the same filters.
//
// A listing page writes its filter state into the URL from an effect, and the
// write is a no-op only when the URL already says what the page would say. That
// test has to be by value and order-insensitive: `page=1&priceRange=0,10000`
// and `priceRange=0,10000&page=1` are the same filters spelled two ways, and a
// string comparison treats the second as a change, writes the URL, re-renders
// the page and re-arms the effect that wrote it. That is the loop /products hit
// in CI ("Maximum update depth exceeded" from updateURL in a passive effect).
//
// Absent and empty are the same thing here: `categories=` and no `categories`
// both mean no category filter, and treating them as different would write a
// URL for a state that did not move.
export const sameFilters = (
  left: Pick<URLSearchParams, "keys" | "get">,
  right: Pick<URLSearchParams, "keys" | "get">
): boolean => {
  const keys = new Set<string>([...left.keys(), ...right.keys()]);
  for (const key of keys) {
    if ((left.get(key) ?? "") !== (right.get(key) ?? "")) return false;
  }
  return true;
};
