/**
 * The rows the paid-intent webhook stamps when a payment lands on an order that is already
 * Cancelled and took nothing: the money is with the platform, so the buyer's gates must stop
 * saying "nothing to claim for".
 *
 * Exported as a builder rather than written inline at the call, because both halves of this where
 * are filters on optional columns and a wrong shape here does not throw - it matches no rows, the
 * stamp is never written, and the buyer keeps reading the sentence the stamp exists to stop. A
 * builder can be walked by optional-column-filters.spec.ts and driven against rows.
 *
 * Both clauses are paired, and neither pairing is decoration. On this schema a plain `null` matches
 * only an explicit null, and a negation does not match an absent field at all: `{ not: { gt: 0 } }`
 * is not `$lte: 0` once Prisma compiles it, so a row whose `refundedMinor` was never set is dropped
 * by three-valued logic. That row refunded nothing - it is the shape this stamp is for - so the
 * absence is an arm of its own in both clauses.
 */
export const cancelledAfterPaymentStampWhere = (orderIds: string[]) => ({
  id: { in: orderIds },
  status: "Cancelled",
  OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }],
  AND: [
    {
      // Three arms, and the third is the one that was there alone: an absent column, an explicit
      // null, or a figure of zero or below. `lte: 0` rather than the negation it replaces
      // (`not: { gt: 0 }`), for the reason this file exists: a negation does not match an absent
      // field on this schema, and ANDing an absence arm beside it leaves the absent row dropped.
      // The comparison says the same thing as an arm of one OR, which is the shape the settle's
      // own absence clauses already use.
      OR: [
        { refundedMinor: null },
        { refundedMinor: { isSet: false } },
        { refundedMinor: { lte: 0 } },
      ],
    },
  ],
});
