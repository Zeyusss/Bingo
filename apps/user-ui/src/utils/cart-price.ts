// One unit price for a cart line, so the cart page, the side cart and the
// checkout summary cannot disagree.
//
// Each of those three worked the price out itself, and each did it
// differently: the cart page showed `price || sale_price || regular_price` on
// the row but summed `sale_price` only, the side cart summed `price` only, and
// the checkout summary took `sale_price ?? price`. A line whose two numbers
// differ - an older line, a variant, a price changed since it was added - made
// the total at the bottom of the page something other than the sum of the rows
// above it, which is the number the buyer is asked to pay.
//
// The rule here is the one order-service charges: resolve-cart-pricing.ts
// takes the product's sale price and caps it at the regular price, because a
// sale price is a discount, never a surcharge.

/** A price as a number. Older cart lines stored amounts as strings. */
export const cartAmount = (value: unknown): number => {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = parseFloat(value.replace(/[^0-9.-]/g, ""));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

/** The quantity on a cart line: a whole number, never negative, at least 0. */
const lineQuantity = (item: any): number => {
  const raw = typeof item?.quantity === "string" ? parseFloat(item.quantity) : item?.quantity;
  const quantity = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 1;
  return quantity > 0 ? quantity : 0;
};

/**
 * What one unit of this line costs.
 *
 * The sale price wins when it has one, then the price stored on the line, then
 * the regular price; a positive amount is preferred over a zero so a line
 * written before sale prices were backfilled is not read as free. The result is
 * capped at the regular price, as the server caps it.
 */
export function cartUnitPrice(item: any): number {
  const sale = cartAmount(item?.sale_price);
  const stored = cartAmount(item?.price);
  const regular = cartAmount(item?.regular_price);
  const chosen = sale > 0 ? sale : stored > 0 ? stored : regular;
  if (regular > 0 && chosen > regular) return regular;
  return chosen > 0 ? chosen : 0;
}

/** What the whole line costs: the unit price times its quantity. */
export function cartLineTotal(item: any): number {
  return cartUnitPrice(item) * lineQuantity(item);
}

/** What the whole cart costs. Every row on the page adds up to this. */
export function cartSubtotal(items: any[] | null | undefined): number {
  if (!Array.isArray(items)) return 0;
  return items.reduce((sum, item) => sum + cartLineTotal(item), 0);
}
