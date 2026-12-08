// The where clauses the seller-ledger repair pass selects with.
//
// Kept as pure functions, in their own module, for the reason
// packages/libs/mongo/unset.ts gives: a wrong filter shape on an optional column does
// not throw, it matches no rows and the feature silently does nothing. `refundStatus`
// is one of those columns - checkout writes orders without it - so the selection goes
// through unset() rather than spelling the absence by hand, and
// tests/unit/optional-column-filters.spec.ts asserts the clause it builds.
//
// The first version of this selection negated the reservation states instead:
// `NOT: { refundStatus: { in: [...] } }`. Measured on a real mongod against a fresh
// order carrying `refundedMinor: 10000` and no `refundStatus` key, that matched 0 rows,
// and so did `{ refundStatus: { notIn: [...] } }` and `{ refundStatus: null }`. Only
// `{ refundStatus: { isSet: false } }` matched. An absent status is exactly the settled
// partial-refund population this arm exists for: a partial refund leaves the order's
// status where it was, and on an order that never carried one that is no field at all.
// The arm-two population fell from 60 to 44 with the negated form, and a partial refund
// that had been repaired at 82cc1083 stopped being repaired.
import { unset } from "@packages/libs/mongo/unset";

/**
 * The refund states that mean money is committed but the buyer does not have it back:
 * a manual refund waiting on a person, a refund the provider has not settled, and a
 * hand payout. `refundedMinor` is written for every one of them, which is why it cannot
 * be the test on its own.
 */
export const RESERVATION_REFUND_STATES = ["manual_pending", "pending", "manual"] as const;

/**
 * The orders the reversal arm reads.
 *
 * Either the status says the refund happened - a full refund, where `refundedMinor`
 * can still be null because the whole order went back - or the refunded total is above
 * zero and the order is not sitting in a reservation state. The second arm is the
 * partial refund, and it has to keep an order whose `refundStatus` was never written,
 * so the absence comes from unset() and not from a negation.
 */
export const sellerLedgerReversalWhere = () => ({
  isDeleted: false,
  OR: [
    { refundStatus: "refunded" },
    {
      refundedMinor: { gt: 0 },
      OR: [
        { refundStatus: { notIn: [...RESERVATION_REFUND_STATES] } },
        ...unset("refundStatus").OR,
      ],
    },
  ],
});
