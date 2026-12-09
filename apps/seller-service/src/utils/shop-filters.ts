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
 * the column was never processed and its purge stalled. `{ not: true }` does not
 * close that on its own: on this client it matches a plain false only, not an
 * absent field (measured in packages/libs/mongo/unset.ts), so a seller row
 * written before the column existed still stalls here until a backfill writes
 * it. Read a pass of this filter as covering only the rows that carry the
 * field.
 */
export const shopsToProcessWhere = (now: Date) => ({
  deletedAt: { not: null, lte: now },
  sellers: { ...notDeletedRequired },
});
