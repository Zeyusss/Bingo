import { refundNotRecordedLine } from "../../../utils/order-refund-state";

/**
 * The refunds this order refused to record, drawn where an admin asks what happened to it.
 *
 * Each row is a `refund_record_refused` event on the order's own log: the payment provider
 * answered and the record write was refused, so the money is somewhere and no column on the order
 * says so. Without this the trace was only readable by a query, and the person reconciling the
 * order was the one reader who could not see it.
 */
export type RefundRecordRefusal = {
  at?: string | null;
  amountMinor: number | null;
  refundOutcome: string | null;
  reason: string;
  /**
   * The state that refused the write. Absent on an event written before it was carried, which is why
   * the line has a fallback rather than assuming one.
   */
  refusedStatus?: string | null;
  /**
   * The entries an unidentified movement could not choose between. Absent on every other reason,
   * and on an event written before the field existed, which is why the sentence reads without it.
   */
  candidates?: { amountMinor: number | null; landedMinor: number; paymentIntentId: string | null }[] | null;
  // `detail` was here and is gone: its only producer was `recordError?.message`, whatever the driver
  // threw, and a raw constraint or table name is jargon on the screen of the person who has to act.
  // The arm's own sentence is the actionable half. A disclosure of the driver's text would need a
  // translation step first, and that is a different row rather than a render.
};

export default function RefundRecordRefusals({ refusals }: { refusals?: RefundRecordRefusal[] | null }) {
  if (!refusals || refusals.length === 0) return null;
  return (
    // Its own block, not a second line under the refund word: the caveat above is amber and 11px
    // too, and set flush it read as the same sentence running on. The rule and the label separate
    // the two, and red rather than amber says this one is a record that has to be written by hand.
    <div className="mt-2 border-t border-divider-on-dark pt-2 space-y-1" data-testid="refund-record-refusals">
      {/* The label carries the "this is a different event" work in words, because the card's own
          amber sentence says the provider refused a refund and this one says the provider sent one.
          Both are true - they are different events - but a rule and a small title left an admin to
          work that out, and a screen that reads as contradicting itself gets read as broken. */}
      <div className="text-[10px] uppercase tracking-wide text-gray-500">
        A separate refund: what the payment provider answered, and this order did not record
      </div>
      {refusals.map((refusal, index) => (
        <p key={`${refusal.at ?? ""}-${index}`} className="text-[11px] leading-snug text-red-400">
          {refundNotRecordedLine(refusal)}
        </p>
      ))}
    </div>
  );
}
