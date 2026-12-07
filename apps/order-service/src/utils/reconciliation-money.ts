// Whether the money on a stamped order has already gone back, and how much of it.
//
// The clear route completes the order it clears, and completing an order whose
// payment was refunded delivers it for money the buyer has had returned. Nothing
// stopped that: a hand refund in the payment provider writes no status on the
// order, and the clear's guard is on the order's status and the stamp, so the
// claim still matched.
//
// Refusing is only half of it. A stamped order whose money has gone back in full
// can never be completed, so a refusal alone leaves it in the queue for good, and
// the stamp is what keeps it out of the lifecycle sweeps, so the row cannot leave
// on its own either. The clear has to state the outcome in the same write:
// completed, or closed as Cancelled with the refund on its record. Which of the
// two it is depends on how much of the order came back, so this decides full from
// partial from untouched, and a partial is refused rather than closed.
//
// Two sources, because either can be the only one that knows: the order's own
// record (a case decision or a refund webhook writes refundedMinor and
// refundStatus), and the provider, asked directly for the charge's refunds. A
// provider that cannot be asked answers "unknown", and an unknown is not a
// refusal - the order's own record is what the caller has to go on. A provider
// "succeeded" is proof the whole order came back: refundStateAtProvider answers
// that only when the settled refunds cover the order's own share.
import type { RefundProviderState } from "./processRefund";

// The order's total in minor units, the same conversion orderTotalMinor makes.
// Kept local rather than imported: that module pulls in the prisma client at load,
// and this one has to stay a pure decision the specs can call without a database.
const totalMinorOf = (total?: number | null) => Math.round(Number(total ?? 0) * 100);

// Every state that means a refund decision already exists on this order, so no
// other path may refund it, queue a refund on it, or close it as though a refund
// were owed: "pending" is a refund the job is retrying, "manual" and
// "manual_pending" are refunds the provider would not send, "refunded" is done,
// and "disputed" is the bank's decision about the same money. The chargeback
// handler writes "disputed" on every order of the payment intent that has no
// refund on it, including one still in pending_payment (orders.ts:1188-1213), and
// a refund issued under it pays the buyer while the bank takes the money back
// too, which is what the cancel guard at orders.ts:4314-4325 refuses. The drain
// that queues a session's refunds asks the same question, and a second copy of
// this list is a second answer to it.
//
// "failed" and "manual_settled" are absent because they are case-row states: both
// are written only on order_cases (case-decision.ts:676, :413), never on
// orders.refundStatus.
export const REFUND_DECIDED_STATES = ["pending", "manual", "manual_pending", "refunded", "disputed"];

const money = (minor: number) => `EGP ${(minor / 100).toFixed(2)}`;

export type RefundOutcome =
  | { kind: "none" }
  | {
      kind: "refunded_in_full";
      refundedMinor: number;
      totalMinor: number;
      /** What the order's record should carry about the money that came back. */
      note: string;
      /** Why a completion is refused even though the row can be closed. */
      completionRefusal: string;
    }
  | {
      kind: "refused";
      reason: "partial" | "in_flight" | "refunded_without_amount" | "unknown_amount";
      completionRefusal: string;
    };

/**
 * What the money says about this order: untouched, back in full, or refused with
 * the sentence that says why.
 */
export const refundOutcome = (
  order: {
    refundStatus?: string | null;
    refundedMinor?: number | null;
    total?: number | null;
  },
  providerState: RefundProviderState,
): RefundOutcome => {
  const totalMinor = totalMinorOf(order.total);
  const recorded = Number(order.refundedMinor ?? 0);
  const status = order.refundStatus ? String(order.refundStatus) : "";
  // Without a total there is nothing to compare what came back against, so no
  // amount can be called full - and "Cancelled" on a partial overstates what the
  // buyer got, which is the same class of wrong statement as a false note.
  const known = totalMinor > 0;

  if (providerState === "inflight") {
    return {
      kind: "refused",
      reason: "in_flight",
      completionRefusal:
        "A refund on this payment is in flight at the provider, so completing the order would race the money back to the buyer.",
    };
  }

  if (providerState === "succeeded") {
    if (!known) {
      return {
        kind: "refused",
        reason: "unknown_amount",
        completionRefusal:
          "The payment provider shows a refund on this payment, but the order records no total, so whether the whole order came back cannot be checked.",
      };
    }
    return {
      kind: "refunded_in_full",
      // The provider is the better record of what it paid; the order's own field
      // is not written here, it is only read.
      refundedMinor: recorded > 0 ? recorded : totalMinor,
      totalMinor,
      note: `The payment provider shows this order's payment refunded in full (${money(totalMinor)}).`,
      completionRefusal:
        "The payment provider shows a refund on this payment, so completing the order would deliver it for money the buyer has had back.",
    };
  }

  if (recorded > 0) {
    if (!known) {
      return {
        kind: "refused",
        reason: "unknown_amount",
        completionRefusal:
          "A refund is already recorded on this order, but the order records no total, so whether the whole order came back cannot be checked.",
      };
    }
    if (recorded < totalMinor) {
      return {
        kind: "refused",
        reason: "partial",
        completionRefusal: `The money came back in part: ${money(recorded)} of ${money(totalMinor)}. The order is still open, so it cannot be closed as refunded.`,
      };
    }
    return {
      kind: "refunded_in_full",
      refundedMinor: recorded,
      totalMinor,
      note: `The order records ${money(recorded)} refunded of ${money(totalMinor)}.`,
      completionRefusal:
        "A refund is already recorded on this order, so completing it would deliver an order the buyer has been paid back for.",
    };
  }

  if (status === "refunded") {
    // The status says the money went back and the order does not say how much, so
    // a close would be a guess about the buyer's money - that part is right. What
    // was wrong is the sentence: "in the refund path" told an admin money was
    // still moving when nothing was, and named no step, so the row sat in the
    // queue behind a refusal that could never change. The amount is the missing
    // fact, and it is what the sentence now says.
    return {
      kind: "refused",
      reason: "refunded_without_amount",
      completionRefusal:
        "This order is marked refunded, but no amount is recorded on it, so the clear cannot tell whether the whole order came back. Nothing is still moving: no refunded amount is recorded on this order, and this screen cannot record it.",
    };
  }

  if (status && REFUND_DECIDED_STATES.includes(status)) {
    return {
      kind: "refused",
      reason: "in_flight",
      completionRefusal:
        status === "disputed"
          ? "This order's payment is under a bank dispute: the money is not ours to refund, and completing it would deliver an order the bank is taking the money back for."
          : `This order's money is already in the refund path (${status}), so completing it would deliver an order that is being paid back.`,
    };
  }

  return { kind: "none" };
};
