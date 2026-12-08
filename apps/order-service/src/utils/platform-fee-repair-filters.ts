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
 * The rows the fee is split over: the session's rows with no recorded fee, plus the session's
 * rows that already carry this intent.
 *
 * Two arms, and the second exists for one failure: a partial checkout write. recordPlatformFee
 * writes the shares one updateMany at a time, so a throw on the second share can leave the first
 * row recorded and the second not. A guard-only population would then hand the whole fee to the
 * single unrecorded row - 10000 where the checkout wrote 5000/5000. A row already recorded from
 * this same intent was pending at mint and held a share, so it belongs in the arithmetic even
 * though it is never written again. The arithmetic set and the write set are different sets on
 * purpose: this clause is the denominator, and orphanedFeeWriteWhere is still the guard on every
 * write, so a row this arm pulls in that is already recorded is not written.
 *
 * This is the closest reconstruction available after the fact, not an exact one: the denominator
 * is "rows with no fee plus rows carrying this intent", not "rows that were pending at mint".
 * One limit, found in review: with two genuinely paid intents on one session, the first arm admits any
 * unrecorded row, including one on a different intent, and once intent A's pass has written its row,
 * that row is recorded and on another intent, so it drops out of B's denominator and B's row is split
 * over fewer rows than the checkout used. No checkout path producing two paid intents on one session
 * was found, so this is a limit and not a defect. The replacement-intent case is the same limit in
 * the order the script runs it: after the live intent's pass writes its row, the dead intent's pass
 * no longer counts that row, so its own row is written 5000, not the 2500 it had in the first denominator.
 *
 * No status arm: the checkout filtered on `pending_payment` because it ran at mint, and this
 * repair runs after the buyer paid, so that arm selects nothing for every order it exists for.
 * No isDeleted arm: a sibling deleted since mint held its share when the fee was charged and has
 * to stay in the denominator for the survivor to get its own share, not the whole fee.
 */
export const sessionSplitRowsWhere = (sessionId: string, intentId: string) => ({
  sessionId,
  OR: [
    { AND: [unset("platformFeeRecordedAt"), { platformFeeMinor: 0 }] },
    { paymentIntentId: intentId },
  ],
});
