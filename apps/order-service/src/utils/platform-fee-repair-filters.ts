// The where clauses the platform-fee repair reads and writes with.
//
// `platformFeeRecordedAt` is optional and no writer ever sets it to null: the only
// orders.create in the app leaves it out, so on a real database every recorded order has
// the key absent rather than null. A plain `platformFeeRecordedAt: null` filter therefore
// matches nothing - measured on a twelve-row database with eleven absent and one hand-made
// explicit null, the filter returned exactly one row, and the repair printed the two
// hand-written nulls as its population while every real orphan stayed invisible. Prisma 6
// does not match `{ field: null }` against an absent field; packages/libs/mongo/unset.ts
// documents the same trap and the three features that shipped dead from it.
//
// So both clauses go through unset(), inside an AND array so they cannot collide with an OR
// the query already has, and their shape is asserted in
// tests/unit/optional-column-filters.spec.ts.
import { unset } from "@packages/libs/mongo/unset";

/**
 * The orders the repair reads: card orders with an intent, no recorded fee and no marker.
 *
 * Both halves of "no recorded fee" are required. A zero is the only stored value that means
 * nobody knows - every order paid before the marker column shipped carries a real fee with
 * no marker, and that fee is already recorded.
 */
export const orphanedFeeWhere = (sessionId?: string | null) => ({
  AND: [
    unset("platformFeeRecordedAt"),
    { platformFeeMinor: 0 },
    { paymentIntentId: { not: null } },
    { isDeleted: false },
    ...(sessionId ? [{ sessionId }] : []),
  ],
});

/**
 * The guard on one write: still unmarked, still zero.
 *
 * The same two facts the read selected on, re-checked at the write, so a fee the checkout
 * recorded between the read and the write keeps its number and a second run writes nothing.
 */
export const orphanedFeeWriteWhere = (id: string) => ({
  id,
  AND: [unset("platformFeeRecordedAt"), { platformFeeMinor: 0 }],
});

/**
 * The rows the fee is split over: the whole session, whatever those orders have become.
 *
 * No status arm. The checkout could filter on `pending_payment` because it ran at mint, when
 * the rows were still pending; this repair runs after the buyer paid, which is the premise of
 * the whole script, so that arm selects nothing for every order the repair exists for -
 * measured on two identical sessions differing only in status, the paid one gave zero rows.
 * No isDeleted arm either: a sibling deleted since mint held its share when the fee was
 * charged and keeps it, so the shares summing to less than the fee across the rows actually
 * written is the correct outcome.
 */
export const sessionSplitRowsWhere = (sessionId: string) => ({ sessionId });
