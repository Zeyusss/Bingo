// Review moderation: a seller can report a review, an admin decides.
//
// A report never hides anything by itself. If it did, a seller could bury a
// one-star review simply by reporting it. Until an admin acts, the review stays
// visible and keeps counting.

// A review is public unless an admin hid it. `not: true` matches false and null,
// but NOT a row where `hidden` is absent: on a required Boolean, Prisma 6.13
// does not match an absent field (checked against a real mongod). Reviews that
// predate the field are made visible by scripts/backfill-legacy-defaults.mjs,
// which sets hidden to false on them. Keep this filter as it is.
export const PUBLIC_REVIEW_WHERE: { hidden: { not: boolean } } = {
  hidden: { not: true },
};

export const reviewIsPublic = (review: { hidden?: boolean | null }): boolean =>
  review?.hidden !== true;

export const REVIEW_TYPES = ["product", "shop"] as const;
export type ReviewType = (typeof REVIEW_TYPES)[number];

export const isReviewType = (value: unknown): value is ReviewType =>
  typeof value === "string" && (REVIEW_TYPES as readonly string[]).includes(value);
