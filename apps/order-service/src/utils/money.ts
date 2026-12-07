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
