// The statuses a product can hold, and the filter values the seller's product
// list offers for them.
//
// One definition, because the two sides drifted: the seller's dropdown offered
// "Inactive", which is not a value prisma's productStatus can hold, so the server
// ignored it and answered with the unfiltered list under a label that promised it
// had filtered (row 421). The screen builds its options from this list and the
// server derives its where clause from the same one, so an option the API cannot
// filter cannot be offered again.
//
// Pending is a real status - a product waiting for review - and it had no option
// at all, which is the other half of the same defect: a state the seller could
// not filter to.
export const PRODUCT_STATUSES = ["Active", "Pending", "Draft"] as const;

export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

export interface StatusFilterOption {
  value: string;
  label: string;
}

/** The seller list's status dropdown, in the order it shows them. */
export const SELLER_STATUS_FILTERS: StatusFilterOption[] = [
  { value: "all", label: "All Status" },
  ...PRODUCT_STATUSES.map((status) => ({
    value: status.toLowerCase(),
    label: status,
  })),
];

/**
 * The stored status a filter value selects, or undefined for "all" and for a
 * value this list does not know.
 *
 * Undefined means "no status filter", which is why an unknown value used to be
 * invisible: it answered with everything instead of nothing. The screen no longer
 * sends one, and this is the function that decides what "known" means.
 */
export const productStatusForFilter = (value: unknown): ProductStatus | undefined => {
  if (typeof value !== "string" || value === "all") return undefined;
  const wanted = value.toLowerCase();
  return PRODUCT_STATUSES.find((status) => status.toLowerCase() === wanted);
};
