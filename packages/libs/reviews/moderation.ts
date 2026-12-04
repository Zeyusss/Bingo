// Review moderation: a seller can report a review, an admin decides.
//
// A report never hides anything by itself. If it did, a seller could bury a
// one-star review simply by reporting it. Until an admin acts, the review stays
// visible and keeps counting.

// A review is public unless an admin hid it. Written as `not: true` rather than
// `false` because reviews that predate this field have no `hidden` at all.
export const PUBLIC_REVIEW_WHERE: { hidden: { not: boolean } } = {
  hidden: { not: true },
};

export const reviewIsPublic = (review: { hidden?: boolean | null }): boolean =>
  review?.hidden !== true;

export const REVIEW_TYPES = ["product", "shop"] as const;
export type ReviewType = (typeof REVIEW_TYPES)[number];

export const isReviewType = (value: unknown): value is ReviewType =>
  typeof value === "string" && (REVIEW_TYPES as readonly string[]).includes(value);
