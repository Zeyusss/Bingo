// The cards' identities, kept apart from the words they print. A case that points at one
// card has to find it by something a copy edit cannot move: the title is the buyer's text,
// and a test that anchors on it reds when someone rewords the label for a copy reason. The
// id is the entry's, the testId is derived from the id, and the title is asserted from this
// table rather than retyped in the case - so a copy edit moves both sides and does not red,
// while a card wired to the wrong entry still does.
export const METRIC_IDS = {
  products: "products",
  listings: "listings",
  ordersToday: "orders-today",
  earnings: "earnings",
  wallet: "wallet",
  conversion: "conversion",
  rating: "rating",
} as const;

export const METRIC_TITLES: Record<keyof typeof METRIC_IDS, string> = {
  products: "Total Products",
  listings: "Active Listings",
  ordersToday: "Orders placed today",
  earnings: "Your earnings",
  wallet: "Available to withdraw",
  conversion: "Conversion Rate",
  rating: "Shop Rating",
};
