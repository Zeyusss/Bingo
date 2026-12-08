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

// An empty sale price the seller sent, as distinct from one the request left out.
//
// The seller's form has always sent `sale_price: ""` when the field is emptied,
// and the two requests mean different things: an edit that never mentions the
// sale price must not touch it, while an emptied field is the seller asking to
// end the discount (row 928). Only the first can be silence, so `undefined` is
// not a clear here - it is the absence of a request.
export const salePriceIsCleared = (value: unknown): boolean =>
  value === null ||
  (typeof value === "string" && value.trim() === "") ||
  (typeof value === "number" && Number.isNaN(value));

export const resolveSalePrice = (input: {
  salePrice?: unknown;
  regularPrice?: unknown;
  existingSalePrice?: number | null;
}): number | null => {
  const regular = positive(input.regularPrice);
  const stored = positive(input.existingSalePrice);

  // The seller emptied the field: the discount ends, and the price to pay is the
  // regular one. Before row 928 this fell through to the stored sale price, so
  // clearing the field kept the discount - and sending the empty string at all
  // was refused with a 400, which left typing the regular price into the sale
  // box as the only way to end a sale.
  if (salePriceIsCleared(input.salePrice)) return regular ?? stored ?? null;

  const requested = positive(input.salePrice);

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
