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
// provider that cannot be asked answers "unknown", and that is not the answer
// "nothing came back" - it is no answer at all. The order's own record is read
// first and decides the row whenever it says anything; when it says nothing, the
// unanswered question refuses the clear instead of letting it through (row 1168:
// a rail with no refund listing completed the order with the question never put).
// A provider "succeeded" is proof the whole order came back: refundStateAtProvider
// answers that only when the settled refunds cover the order's own share.
import { REFUND_DECIDED_STATES } from "@packages/utils/order-status";
import { formatEgp } from "@packages/utils/currency";
import type { RefundProviderState } from "./processRefund";

// The order's total in minor units, the same conversion orderTotalMinor makes.
// Kept local rather than imported: that module pulls in the prisma client at load,
// and this one has to stay a pure decision the specs can call without a database.
const totalMinorOf = (total?: number | null) => Math.round(Number(total ?? 0) * 100);

// Every state that means a refund decision already exists on this order, and the
// comment on it, live in the shared status module: the admin reconciliation queue
// asks the same question of the row it is about to complete, and a second copy of
// this list is a second answer to it.
export { REFUND_DECIDED_STATES };

// The shared formatter, not a fourth spelling of the same figure: an admin reads
// these sentences beside a column that now prints through the same function, and
// "EGP 300.00" next to "300.00 EGP" is how two figures for one order look different.
const money = (minor: number) => formatEgp(minor / 100);

export type RefundOutcome =
  // Nothing has gone back, and that is known: the provider answered that it holds no
  // refund for this order and the record shows none. A provider that could not be asked
  // is not this case - it is "unaskable", below.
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
      reason:
        | "partial"
        | "in_flight"
        | "refunded_without_amount"
        | "unknown_amount"
        | "unaskable"
        | "unrecognised_refund_status";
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
        completionRefusal: `The money came back in part: ${money(recorded)} of the ${money(totalMinor)} taken. The order is still open, so it cannot be closed as refunded.`,
      };
    }
    return {
      kind: "refunded_in_full",
      refundedMinor: recorded,
      totalMinor,
      note: `The order records ${money(recorded)} refunded of the ${money(totalMinor)} charged.`,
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

  // The values the writers put on this column, named rather than assumed to be all of
  // them: the order records a refund decision, so the clear cannot close it on that
  // record alone.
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

  // Row 1133. The values a writer can put on this column are the ones named above -
  // pending, manual, manual_pending, refunded and disputed - and the empty status a row
  // written before the column existed carries. A value that is none of those is a state
  // nobody has decided the meaning of, and this arm used to pass it through to the
  // provider questions below, where an order with no recorded refund and a provider
  // holding none completes. Reading an unclassified value as "no refund" is the failure
  // this file exists to stop, so it refuses and names what has to change.
  if (status !== "") {
    return {
      kind: "refused",
      reason: "unrecognised_refund_status",
      completionRefusal: `This order records the refund status "${status}", which this check does not know, so whether the money came back cannot be told from it. Completing the order could deliver it for money the buyer has already had returned. The status has to be one this check knows before the order can be cleared.`,
    };
  }

  // The last arm, and the one row 1168 is about. Every arm above that can decide from the
  // order's own record has already returned, so what is left is a row whose record says
  // nothing and a provider answer of "unknown". Reading that as "nothing came back"
  // completes an order that may already have been paid back, which is the failure this
  // file exists to stop - the question was never answered, so the clear must not act as if
  // it was. Same shape as the capture check the case completion makes: a question that
  // could not be settled refuses rather than passing.
  //
  // The sentence names no cause, because "unknown" is not one cause. refundStateAtProvider
  // answers it for six different situations - a rail with no refund listing, an order with no
  // payment intent to ask about, a provider read that threw, a live refund covering less than
  // this order's share, attempts that cannot be attributed with no total to compare against,
  // and a live refund on the intent that carries no order id - and only some of those are an
  // outage. Four of the six are rows where an operator has the most to do, and naming the
  // wrong one sends them looking for a fault that is not there. So it says what is known (the
  // record shows no refund) and what is not (whether the provider returned any of the money),
  // and a later row can split the type so the sentence can say more.
  if (providerState === "unknown") {
    return {
      kind: "refused",
      reason: "unaskable",
      completionRefusal:
        "This order's record shows no refund, and whether the payment provider has returned any of this money could not be established. Completing the order could deliver it for money the buyer has already had back.",
    };
  }

  // The provider answered and holds no refund for this order.
  return { kind: "none" };
};
