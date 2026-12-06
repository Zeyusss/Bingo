import type { Prisma } from "@prisma/client";

// Review moderation: a seller can report a review, an admin decides.
//
// A report never hides anything by itself. If it did, a seller could bury a
// one-star review simply by reporting it. Until an admin acts, the review stays
// visible and keeps counting.

// A review is public unless an admin hid it. `not: true` matches false and null,
// but NOT a row where `hidden` is absent, which is every review written before
// the column existed: on Mongo, Prisma 6.13 does not match an absent field here
// (checked against a real mongod). So the filter carries both arms, the same
// shape getSellerInfo uses for shops.isDeleted: absent counts as visible.
// scripts/backfill-legacy-defaults.mjs still fills the old rows in; this keeps
// them visible whether or not it has run.
// `satisfies` rather than an annotation: the field names are checked against the
// shopReviws model, but the exported type stays a plain object literal, which is
// assignable to productReviewsWhereInput too.
export const PUBLIC_REVIEW_WHERE = {
  OR: [{ hidden: { not: true } }, { hidden: { isSet: false } }],
} satisfies Prisma.shopReviwsWhereInput;

export const reviewIsPublic = (review: { hidden?: boolean | null }): boolean =>
  review?.hidden !== true;

export const REVIEW_TYPES = ["product", "shop"] as const;
export type ReviewType = (typeof REVIEW_TYPES)[number];

export const isReviewType = (value: unknown): value is ReviewType =>
  typeof value === "string" && (REVIEW_TYPES as readonly string[]).includes(value);
