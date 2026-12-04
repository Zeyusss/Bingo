// One currency across every surface. The shop prices in EGP, so a bare "$" next
// to a total reads as dollars to whoever is paying or reconciling it, and two
// screens showing the same order in two currencies is worse than either.
export const CURRENCY = "EGP";

// Two decimals and thousands separators: a six-figure total is read as
// 1,234,567.00, not as 1234567.00.
const AMOUNT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// A price that is missing or unreadable shows a dash. Printing "0.00 EGP" for it
// would read as a free item when the price simply failed to load.
export const MISSING_AMOUNT = "\u2014";
const toAmount = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
};

export const formatEgp = (value: number | string | null | undefined): string => {
  const amount = toAmount(value);
  return amount === null ? MISSING_AMOUNT : `${AMOUNT.format(amount)} ${CURRENCY}`;
};

// The cart's free-shipping threshold. It was written into the cart strip, the
// strip's "add X more" line and the header banner separately, in three
// formats, so the page could promise free shipping at two different totals.
export const FREE_SHIPPING_THRESHOLD_EGP = 5000;

// Chart axes and tooltips: the same currency, without the cents a tick label
// has no room for.
const COMPACT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export const formatEgpCompact = (value: number | string | null | undefined): string => {
  const amount = toAmount(value);
  return amount === null ? MISSING_AMOUNT : `${COMPACT.format(amount)} ${CURRENCY}`;
};
