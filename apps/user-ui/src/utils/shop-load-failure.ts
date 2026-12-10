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

/**
 * What the retry panel says under its heading, by class.
 *
 * Fixed sentences, because the string this replaces was the exception's own message
 * and the exception is the HTTP client's: a dropped connection put
 * "connect ECONNREFUSED 127.0.0.1:18091" on the page, and with
 * SELLER_SERVICE_INTERNAL_URL set (utils/seller-read-endpoint.ts) the address in that
 * message is seller-service's own host and port, so an internal address reached a
 * shopper's screen. A status code is no better: "The shop service answered 429" tells
 * a shopper nothing they can act on. Both stay in the console.error the caller already
 * writes, where the error object carries the status and the message.
 *
 * The busy sentence is its own case because a rate limit is the one failure with a
 * different instruction: wait a moment, nothing about the shop changed. It names the
 * same interval as the paragraph above it ("Try again in a moment"), because one card
 * giving two different waits reads as two systems talking.
 */
export const shopLoadMessage = (
  failure: ShopLoadFailure,
  status: number | undefined,
): string => {
  if (failure === "missing") return "Shop not found";
  if (status === 429) return "This shop is busy right now, try again in a moment.";
  return "The shop could not be reached just now.";
};
