// The shop reads' seller clauses, kept pure so a spec can import them without
// loading Prisma.
import { liveVerifiedSellerIs, notDeletedRequired } from "@packages/libs/mongo/unset";

/** The storefront read: a shop is public once its seller is verified and live. */
export const verifiedSellerWhere = () => ({
  sellers: { is: { ...liveVerifiedSellerIs } },
});

/**
 * The shops the purge job may process: past their deletion date, with a seller
 * that is not already deleted.
 *
 * `isDeleted: false` was an equality here, so a shop whose seller row predates
 * the column was never processed and its purge stalled; `{ not: true }` matches
 * a plain false and an absent field alike, which is the safe direction - a
 * missing value means the row predates the column, so it was never deleted.
 */
export const shopsToProcessWhere = (now: Date) => ({
  deletedAt: { not: null, lte: now },
  sellers: { ...notDeletedRequired },
});
