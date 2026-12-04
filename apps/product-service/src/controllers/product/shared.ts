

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

// A product is only public when its shop is public. The listings, search and
// the category counts all read products directly, so a shop that was deleted,
// whose seller was blocked, or whose verification was revoked kept its products
// on sale in every one of those places even though its own pages were gone.
export const publicShopFilter = () => ({
  Shop: {
    is: {
      OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }],
      sellers: {
        isVerified: true,
        isBlocked: false,
        OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }],
      },
    },
  },
});
