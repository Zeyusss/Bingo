// The return window a product offers, and the number that stands in when a
// seller has not chosen one.
//
// It lives in a shared package rather than inside the case rules because two
// apps need the same answer: order-service decides when a buyer may open a case,
// and product-service returns the effective window with the product so the
// buyer's page can show the seller's own number instead of a hardcoded
// sentence. One definition, so a change to the default reaches both without a
// second patch and without either app writing the number itself.
export const RETURN_WINDOW_DEFAULT_DAYS = 14;

/**
 * The return window for a product. The column's default only applies to rows
 * written after it existed, so every product that predates it is null, and null
 * has to mean the default: a missing number is not a refusal to accept returns.
 */
export const returnWindowDaysOf = (
  product?: { returnWindowDays?: number | null } | null,
): number => {
  const days = product?.returnWindowDays;
  return typeof days === "number" && Number.isFinite(days) && days > 0
    ? days
    : RETURN_WINDOW_DEFAULT_DAYS;
};
