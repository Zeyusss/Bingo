// One currency in the admin dashboard. The shop prices in EGP, so a bare "$"
// next to a total reads as dollars to whoever is reconciling the orders, and it
// disagreed with the "EGP" on the payments screen beside it.
export const CURRENCY = "EGP";

// Two decimals and thousands separators: a six-figure total is read as
// 1,234,567.00, not as 1234567.00.
const AMOUNT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export const formatEgp = (value: number | string | null | undefined): string => {
  const amount = Number(value ?? 0);
  return `${AMOUNT.format(Number.isFinite(amount) ? amount : 0)} ${CURRENCY}`;
};

// The order status colours live here so the orders table and the payments table
// cannot drift: Cancelled used to fall through to the same yellow as Pending, so
// a cancelled order and a pending one looked the same.
const ORDER_STATUS_CLASSES: Record<string, string> = {
  paid: "bg-green-100 text-green-800",
  pending: "bg-yellow-100 text-yellow-800",
  cancelled: "bg-red-100 text-red-800",
};

export const orderStatusClass = (status?: string | null): string =>
  ORDER_STATUS_CLASSES[(status ?? "").toLowerCase()] ??
  "bg-gray-100 text-gray-800";
