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
 * The largest window a seller may set - the product schema's own `.max(30)` in
 * apps/product-service/src/schemas/product.schemas.ts. Named here because the case gate
 * needs it as an answer, not as a rule: when an order has lines but their product rows
 * did not come back, the widest window the product could have had is the only answer that
 * cannot shorten a buyer's deadline.
 */
export const RETURN_WINDOW_MAX_DAYS = 30;

/**
 * How long after the estimated delivery date a case may still be opened. One of the two
 * clocks the case deadline is the later of, and it lives here for the same reason the
 * window does: the buyer's product page prints the deadline, and a second copy of the
 * number in the UI would be a promise the gate could refuse.
 */
export const CASE_WINDOW_DAYS = 30;

/**
 * The furthest the platform can pay a refund, counted from the transaction. Past it a
 * case could only be refused at the end, so the gate refuses it on the day instead.
 */
export const REFUND_LIMIT_DAYS = 180;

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
