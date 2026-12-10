/**
 * What a failed read of a shop says about the shop.
 *
 * Two answers are about the shop and the rest are about the service, and the page has
 * to tell them apart because it shows them differently: "Shop Not Found" for a shop
 * that is not there, a retry for one that is. A 404 is no shop with that segment. A
 * 400 is a segment that is neither a shop id nor a slug, which the controller refuses
 * (apps/seller-service/src/controllers/seller/shop.ts:259-262) - that URL names no
 * shop either, so telling the shopper "the shop is still here" would be false
 * reassurance about a shop the address never named.
 *
 * Everything else - a 429 from either limiter, a 5xx, a redirect nobody followed, no
 * response at all - is the service not answering, which says nothing about whether the
 * shop exists. A 3xx belongs here and not with the empty-shop case: an unexpected
 * redirect is a broken hop, not a shop that was deleted.
 *
 * A function rather than a ternary inside the component, for the reason the refund
 * predicates are functions: a branch that lives inside a component cannot be asserted,
 * and this one decides what a shopper is told about their own shop.
 */

export type ShopLoadFailure = "missing" | "unavailable" | null;

export const classifyShopLoadFailure = (status: number | undefined): ShopLoadFailure =>
  status === 400 || status === 404 ? "missing" : "unavailable";
