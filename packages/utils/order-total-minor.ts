// The order's total in minor units, for the refund form's arithmetic.
//
// The order page's own read types this field as a number and the read can still hand back
// null, so `Math.round(Number(order.total) * 100)` priced a null total as 0 and the form
// printed "this order's total is zero, so nothing was charged" - a claim about money made
// from a read that carried none. `Number.isFinite` catches undefined already, because
// `Number(undefined)` is NaN; null is the one that slips through, because `Number(null)` is
// 0. Everything this cannot price arrives as NaN, which the form reads as "no total was
// given", never as a total of zero.
export const orderTotalMinorOf = (total: unknown): number => {
  const major =
    typeof total === "number"
      ? total
      : typeof total === "string" && total.trim() !== ""
        ? Number(total)
        : Number.NaN;
  return Number.isFinite(major) ? Math.round(major * 100) : Number.NaN;
};
