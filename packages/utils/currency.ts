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

// The one conversion from the major units `orders.total` stores to the minor units
// every money fact in the log is written in. orders.ts:276 writes the total as
// `(amountMinor ?? 0) / 100`, and `refund_settled` adds `data.amountMinor`, so a
// reader that hands the stored total to something expecting minor is off by a
// hundred: a 1,500.00 EGP refund of a 5,000.00 EGP order then compares as 150000
// against 5000 and reads as a full refund. The conversion lives here, once, so a
// caller passes what it has and no caller multiplies by hand.
export const toMinorUnits = (major: number | string | null | undefined): number | null => {
  const amount = toAmount(major);
  return amount === null ? null : Math.round(amount * 100);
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
