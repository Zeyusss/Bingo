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
  data: { refundStatus: string; refundOwedMinor: null; refundSettledBaseMinor?: null; refundedMinor?: number } & Record<string, unknown>;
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
  /**
   * The order's settled marker as it reads now, and the status it carried. The
   * provider has confirmed the money is back, so the marker has to say so in the
   * same write: without it a row that already carried a lower marker keeps that
   * lower figure for good, and the column revenue subtracts then understates what
   * went back. Omitted only by a caller that has no order row to read.
   */
  currentSettledMinor?: number | null;
  statusBefore?: string | null;
  now?: Date;
  /**
   * The provider refunds this write counts. Passed through to the marker's id list and to the
   * where, so a refund the provider later fails can take this money back off - and so a
   * replayed raise for the same refund is refused rather than counted twice.
   *
   * A list rather than one id because the reading that decides a full refund names every refund
   * that moved, and "refunded in full" can be several of them. A caller that has no reading to
   * take them from passes none, and its write is exactly what it was: no claim, so a failure
   * cannot lower money this write could not name.
   */
  refundIds?: string[] | null;
}): ProviderRefundWrite => {
  // Required lazily rather than imported at the top: order-refund-record builds the Prisma
  // client at module load, so a top-level import makes every module that reaches this one
  // unloadable without a DATABASE_URL - including the expiry decision and its spec, which
  // have no database and never did. Same pattern as case-release.ts and
  // settle-pending-refund.ts.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { settledMarkerFor } = require("./order-refund-record");
  const recorded = Math.max(0, Math.round(Number(input.recordedMinor ?? 0)));
  const refunded = Math.max(0, Math.round(Number(input.refundedMinor ?? 0)));
  // What the record will say went back once this write lands. The marker has to end
  // here, not at whatever it held before: the provider has confirmed the money is back.
  const settledAfter = Math.max(recorded, refunded);
  // The marker the row carries now. Only a row that has one needs this figure: the helper
  // below assigns the committed figure to a row with no marker, whatever amount it is given,
  // so a fallback for the markerless case would change no answer - which is why there is not
  // one here, and why `settledMinorOf` is the only place that rule is spelled.
  const markerBefore =
    input.currentSettledMinor === null || input.currentSettledMinor === undefined
      ? 0
      : Math.max(0, Math.round(Number(input.currentSettledMinor)));
  // The same helper every other settled write uses, so the arithmetic cannot drift from
  // theirs: it increments an existing marker and sets an absent one. The amount it moves
  // is what is left between the marker and the figure this write records.
  const refundIds = (input.refundIds ?? []).filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  const settled =
    input.currentSettledMinor === undefined && input.statusBefore === undefined
      ? {}
      : settledMarkerFor({
          currentMarker: input.currentSettledMinor ?? null,
          statusBefore: input.statusBefore ?? null,
          amountMovedMinor: Math.max(0, settledAfter - markerBefore),
          committedTotalAfterMinor: settledAfter,
          now: input.now ?? new Date(),
          refundIds,
        });
  // The id claim, shared by both arms below: an id already counted or already failed cannot
  // be counted again, and a caller that names none is untouched. Prisma's list filters have no
  // `not`, so the refusal is one top-level NOT over both lists.
  const idClaim =
    refundIds.length > 0
      ? {
          // One NOT per list, each wrapping a single condition: an array under NOT reads
          // differently depending on whether the engine means "none of these" or "not all of
          // these", and a single-object NOT does not.
          AND: [
            { NOT: [{ refundSettledIds: { hasSome: refundIds } }] },
            { NOT: [{ refundFailedIds: { hasSome: refundIds } }] },
          ],
        }
      : {};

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
      data: { refundStatus: REFUND_STATUS_REFUNDED, refundOwedMinor: null, refundSettledBaseMinor: null, ...settled },
    };
  }

  return {
    recordsMoney: true,
    where:
      recorded === 0
        ? { OR: [...unset("refundedMinor").OR, { refundedMinor: 0 }], ...idClaim }
        : { refundedMinor: recorded, ...idClaim },
    data: {
      refundStatus: REFUND_STATUS_REFUNDED,
      // Same reason as the arm above: the money is back, so nothing is owed.
      refundOwedMinor: null, refundSettledBaseMinor: null,
      refundedMinor: refunded,
      ...settled,
    },
  };
};
