// One currency in the admin dashboard. The formatter itself lives in
// packages/utils/currency.ts so the user and seller UIs cannot drift from it.
export { CURRENCY, formatEgp } from "@packages/utils/currency";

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
