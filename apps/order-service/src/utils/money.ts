// The money arithmetic every cart path needs, in one place.
//
// A line is quantity x sale_price and that product is raw: most prices are not
// representable in binary floating point (9.95 x 3 is 29.849999999999998), so the
// raw sum is what four places in this service build, each rounding it to piasters
// on its own. Two of those roundings are the session total and the order rows, and
// they could disagree (row 500). They cannot disagree about the arithmetic now:
// the multiply, the sum and the rounding live here, and a call site chooses only
// where it rounds.
//
// This is not the seller dashboard's question. Its per-product rows round each
// product on its own on purpose (row 564, product-line-totals.ts); that rounding
// is a different decision and does not belong here.
export interface PricedLine {
  quantity: number;
  sale_price: number;
}

/** One line's raw money: quantity x price, unrounded. */
export const lineAmount = (line: PricedLine): number => line.quantity * line.sale_price;

/**
 * A set of lines summed raw, unrounded. The caller decides where to round: the
 * session total rounds this once, and so does each shop's order total, which is
 * why they are two roundings of the same sums rather than one derived from the
 * other.
 */
export const sumLineAmounts = (lines: readonly PricedLine[]): number =>
  lines.reduce((sum, line) => sum + lineAmount(line), 0);

/** Money, not arithmetic: the amount in piasters, rounded once. */
export const toPiastres = (value: number): number => Math.round(value * 100) / 100;

/**
 * The most a cart may total, in EGP.
 *
 * One line is bounded twice - quantity against stock, and a unit price capped at 1e6 EGP by
 * `isPriceWithinCeiling` at both doors - so a line tops out at 1e12 EGP. Nothing bounds how many
 * lines a cart holds: the schema has one row per product, the only writer of `cart_items` bounds
 * quantity against stock and never counts lines, the read takes no limit, and the session route
 * refuses only an empty cart. So the sum is bounded by the catalogue alone, and at 91 maxed lines it
 * passes 2^53 piastres in `toPiastres`, where the rounded figure stops being exact. The failure is
 * quiet: the total is a few piastres off, which is still a plausible number, and every commission
 * base and refund cap downstream inherits it.
 *
 * 1e13 EGP is ten maxed lines and four orders of magnitude above anything this marketplace sells. It
 * is a ceiling on the total, not on the line count: a hundred cheap lines are arithmetically fine,
 * and a line-count cap would not stop the case that is not.
 */
export const MAX_CART_TOTAL_EGP = 1e13;

/**
 * What a buyer reads when their cart is over the ceiling.
 *
 * The figure is the guard's business, not the buyer's: fourteen digits teach them nothing they can
 * act on, and the one thing they can act on is removing lines. So the sentence says the cart is past
 * the largest total the marketplace will price - the fact, in words a person can hold - and the
 * number stays in the constant above and in the PR body, where a reader who has to check it can find
 * it. A refusal is the safe direction even though it stops a sale: a total quietly brought down to
 * the limit would charge for goods the total does not describe, which is the failure this ceiling
 * exists to prevent.
 */
export const cartTotalCeilingMessage = (): string =>
  "This cart's total is past the largest total this marketplace will price, so it cannot be charged exactly. Remove some lines and try again.";

/** Whether a subtotal, in EGP, is over the ceiling. A non-finite figure is not: nothing can be priced from it. */
export const cartTotalOverCeiling = (subtotalEgp: number): boolean =>
  Number.isFinite(subtotalEgp) && subtotalEgp > MAX_CART_TOTAL_EGP;
