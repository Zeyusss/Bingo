// What a provider-confirmed refund writes on the order it closes. Row 462.
//
// The reconciliation clear could close an order as Cancelled because the payment
// provider showed the money already back in full, and it recorded that in prose
// only: a refundNote sentence, and the amount in the audit row's metadata. A log
// is not a field a report reads, so every figure that sums refundedMinor - net
// revenue, the seller totals, the refund queue's own numbers - missed a refund
// that had really happened, and the order read Cancelled with a sentence in a
// text column.
//
// Leaving the field unwritten was defensible while the provider was the only
// record: writing an amount inferred from the provider risks counting the same
// money twice when a refund webhook later writes the field. So the write is
// guarded rather than blind - it lands only while the order still records less
// than the amount the provider has paid, and it names the value it read, so a
// concurrent writer wins and this caller is told to reload instead of
// overwriting. The Stripe charge.refunded webhook assigns the charge's cumulative
// amount rather than adding to it, so a later webhook corrects this value instead
// of doubling it.
import { unset } from "@packages/libs/mongo/unset";

/** The value refundStatus takes once the money is back. Same string every other refund path writes. */
export const REFUND_STATUS_REFUNDED = "refunded";

export type ProviderRefundWrite = {
  /** Whether this write records an amount at all. */
  recordsMoney: boolean;
  /** The clause the write must still match, or null when there is no amount to write. */
  where: Record<string, any> | null;
  data: { refundStatus: string; refundOwedMinor: null; refundSettledBaseMinor?: null; refundedMinor?: number };
};

/**
 * `refundedMinor` is a running total with several writers (a case decision, a
 * case's manual clear, the webhook), so this one neither assigns a stale number
 * over someone else's nor adds to a value it read outside the write. It is a
 * compare-and-set on the number it read:
 *
 *   - the order records nothing: match an absent field, a null, or a zero, which
 *     are the three shapes "nothing refunded" has on Mongo;
 *   - the order records something: match exactly that number, so a writer that
 *     moved it in between makes this write match nothing and the caller reload.
 *
 * A count of 0 is answered the way the route already answers a lost claim: 409,
 * reload, and the retry reads the state the other writer committed.
 */
export const providerRefundWrite = (input: {
  /** What the order records now, in minor units. */
  recordedMinor: number;
  /** What the provider's answer proves was paid back, in minor units. */
  refundedMinor: number;
}): ProviderRefundWrite => {
  const recorded = Math.max(0, Math.round(Number(input.recordedMinor ?? 0)));
  const refunded = Math.max(0, Math.round(Number(input.refundedMinor ?? 0)));

  if (refunded <= recorded) {
    // Nothing to add: the record already covers it. The status still says what is
    // true - the provider shows the money back - and the amount is left alone.
    return {
      recordsMoney: false,
      where: null,
      // refundOwedMinor is cleared with the status, the way the three sibling
      // writes do it (case-decision.ts:314, orders.ts:1329, orders.ts:3539): a row
      // that says the money is back must not still say an amount is owed, and the
      // admin refund queue's display helper reads that field without the status.
      data: { refundStatus: REFUND_STATUS_REFUNDED, refundOwedMinor: null, refundSettledBaseMinor: null },
    };
  }

  return {
    recordsMoney: true,
    where:
      recorded === 0
        ? { OR: [...unset("refundedMinor").OR, { refundedMinor: 0 }] }
        : { refundedMinor: recorded },
    data: {
      refundStatus: REFUND_STATUS_REFUNDED,
      // Same reason as the arm above: the money is back, so nothing is owed.
      refundOwedMinor: null, refundSettledBaseMinor: null,
      refundedMinor: refunded,
    },
  };
};
