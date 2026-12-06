// The where clauses the public shop reads share, kept apart from
// shop-visibility.ts so a spec can import them without loading Prisma.
//
// The seller arm is the one that matters. sellers.isDeleted is required, so it
// cannot be asked for `isSet: false`, and `{ not: true }` is the safe form:
// Mongo's $ne matches a seller row written before the column existed, and that
// row was never deleted. `isDeleted: false` is an equality, matches neither an
// absent field nor a null one, and hides a live seller's shop from the read.
import { liveVerifiedSellerIs, withNotDeleted } from "@packages/libs/mongo/unset";

/** A shop whose seller is verified, not blocked and not deleted. */
export const publicSellerClause = () => ({
  sellers: { is: { ...liveVerifiedSellerIs } },
});

/** The homepage's top-seller strip: live shops among these ids. */
export const topShopWhere = (shopIds: string[]) =>
  withNotDeleted({
    id: { in: shopIds },
    // soft-deleted shops stay out of the public listing
    AND: [publicSellerClause()],
  });

/** The AND list the shop listing puts on its filters. */
export const publicShopAndClause = () =>
  withNotDeleted({ AND: [publicSellerClause()] }).AND;
