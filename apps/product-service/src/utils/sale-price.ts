// A product always has a price a buyer can be charged. `sale_price` used to be
// nullable, so a product with no discount had no value there at all: price
// sorts treated it as free, and the price filter had to check two fields.
//
// Every write now stores one. A product without a discount stores its regular
// price in `sale_price`, so `sale_price` alone is always the price to pay.

const positive = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : parseFloat(String(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
};

export const resolveSalePrice = (input: {
  salePrice?: unknown;
  regularPrice?: unknown;
  existingSalePrice?: number | null;
}): number | null => {
  const requested = positive(input.salePrice);
  const regular = positive(input.regularPrice);
  const stored = positive(input.existingSalePrice);

  // A sale price is only a discount while it sits at or below the regular
  // price. When the seller lowers the regular price of a product that has no
  // discount, the old regular price is still sitting in sale_price, and
  // checkout would charge it: the card shows 80, the buyer pays 100.
  const candidate = requested ?? stored ?? regular;
  if (candidate === null) return null;
  if (regular !== null && candidate > regular) return regular;
  return candidate;
};

// True when the stored product predates the rule and needs the backfill.
export const salePriceIsMissing = (value: unknown): boolean =>
  value === null || value === undefined || (typeof value === "number" && !Number.isFinite(value));
