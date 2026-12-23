// What an empty order list says, decided from what the seller actually set (row 3783).
//
// The pair "No orders found" / "Orders will appear here when customers place them" is a claim about
// the shop, and it is true only when nothing is narrowing the list. A search, a status, a delivery
// status each make it false while the shop is full: the seller is told they have no orders with the
// one they are looking for a keystroke away.
//
// The controls are read from the values the page also hands to FilterControls - the same object, not
// a list kept beside it - so a filter added to that set is counted here without an edit to this file.
// That is the only way the shop sentence can be held to "nothing is active at all" as filters are
// added: a second list would be a second thing to forget.
//
// A term of spaces is no search, which is the endpoint's own line: getSellerOrders trims the term
// and filters only when something is left
// (order-service/src/controllers/order/orders.ts:4229), so the sentence and the query it describes
// cannot disagree about whether a search happened.

export type OrdersEmptyArm =
  | { kind: "shop" }
  | { kind: "search" | "filters" | "both"; sentence: string; action: string; clears: string[] };

// The name a filter carries into the sentence, from its own key: `deliveryStatus` is "delivery
// status". A map would be a second place to name the filter, and the sentence would keep the old
// name for a filter that was renamed.
const labelOf = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();

// The sentinels the hook and the selects use for "not set": `all` for the selects, empty for the
// free-text ones, and an absent key for a control a page has not mounted.
const isSet = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== "" && value !== "all";

const listOf = (items: string[]): string =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

export const ordersEmptyArmOf = (
  search: string,
  filterValues: Record<string, unknown>
): OrdersEmptyArm => {
  const term = search.trim();
  const activeFilters = Object.keys(filterValues).filter((key) => isSet(filterValues[key]));
  const named = activeFilters.map(labelOf);
  const filtersPhrase =
    named.length === 1 ? `${named[0]} filter` : `${listOf(named)} filters`;

  // `clears` carries the hook's own keys, so the button clears exactly what is set and nothing the
  // seller did not choose: a button that silently drops a filter is worse than the wrong sentence.
  if (term && activeFilters.length > 0) {
    return {
      kind: "both",
      sentence: `No orders match "${term}" with the ${filtersPhrase} applied`,
      action: "Clear search and filters",
      clears: ["search", ...activeFilters],
    };
  }

  if (term) {
    return {
      kind: "search",
      sentence: `No orders match "${term}"`,
      action: "Clear search",
      clears: ["search"],
    };
  }

  if (activeFilters.length > 0) {
    return {
      kind: "filters",
      sentence: `No orders match the ${filtersPhrase}`,
      action: "Clear filters",
      clears: activeFilters,
    };
  }

  return { kind: "shop" };
};
