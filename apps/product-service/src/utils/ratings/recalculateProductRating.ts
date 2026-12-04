// A product's rating is the average of the reviews that still count, and a
// review only counts while its buyer's order still stands (delivered, not since
// cancelled, refunded or disputed). The rule lives in @packages/libs so the
// order service can apply the same one when an order changes.
export { recalculateProductRating } from "@packages/libs/ratings/standing-reviews";
