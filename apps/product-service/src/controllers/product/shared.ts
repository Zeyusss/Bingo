

export const DEFAULT_PROFILE_IMAGE =
  "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756";

export const DEFAULT_COVER_IMAGE =
  "https://ik.imagekit.io/w7lwh7wre/cover-handmade.webp?updatedAt=175424311149";

// The availability filter the UI sends ("In Stock"/"Out of Stock"), plus the
// older snake_case values. Both selected means no stock filter.
export const stockFilterFromQuery = (
  status: unknown,
): Record<string, any> | null => {
  const values = (Array.isArray(status) ? status : [status])
    .flatMap((v) => (typeof v === "string" ? v.split(",") : []))
    .map((v) => v.trim().toLowerCase().replace(/\s+/g, "_"));
  const wantsIn = values.includes("in_stock");
  const wantsOut = values.includes("out_of_stock");
  if (wantsIn && wantsOut) return null;
  if (wantsIn) return { stock: { gt: 0 } };
  if (wantsOut) return { stock: { lte: 0 } };
  return null;
};

// The price a buyer pays is the sale price, or the regular price when the
// product has no sale price. Both kinds must match the filter.
export const priceRangeFilter = (min: number, max: number) => ({
  OR: [
    { sale_price: { gte: min, lte: max } },
    {
      AND: [
        { OR: [{ sale_price: null }, { sale_price: { isSet: false } }] },
        { regular_price: { gte: min, lte: max } },
      ],
    },
  ],
});

// A filter value can arrive as one string, a comma-joined string, or an array of
// either. Wrapping "M,L" as a single value made Prisma look for a size literally
// called "M,L", so picking two sizes returned nothing.
export const listFromQuery = (value: unknown): string[] => {
  const raw = Array.isArray(value) ? value : [value];
  const values: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed && !values.includes(trimmed)) values.push(trimmed);
    }
  }
  return values;
};
