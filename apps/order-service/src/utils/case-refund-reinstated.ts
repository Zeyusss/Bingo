// The other half of a reinstatement. A case's hand refund is not the session's obligation,
// so the drain cannot carry it and the re-open in refund-obligation-reopen.ts never sees it.
//
// The shape of the hole: a case decides a hand refund, and the decision writes the amount on
// the order as a reservation (`refundStatus: "manual_pending"`, `refundOwedMinor`, and the
// settled base it is measured from) before anybody sends it. A chargeback on that payment
// then takes the money, and closeLostChargeback releases the reservation - it has to, because
// the bank already returned the buyer's money and leaving the hold would keep the shop's
// available figure down for a payout nobody would ever send. When `charge.dispute.
// funds_reinstated` later brings the money back, the buyer's bank takes it off the buyer
// again, so the refund the case decided is owed again - and nothing puts the reservation
// back. The case's settle route then refuses with `not_reserved` (it will not pay money the
// order has no record of), so the row is closed to a person in both directions.
//
// This re-prices it from the order's own facts, through the same function the settle route
// and the admin panel price with (caseHandRefundPrice, @packages/utils/order-status), and
// writes the reservation through the one writer every cap goes through (withRefundedMinor).
// It is not a second pricing path and it moves no money: it records what the case already
// decided as owed again, and the settle route does the paying.
//
// Why the reservation is the decision's amount and not the priced remainder: the settle route
// refuses a payout larger than what the order records as reserved (`reserved < amountMinor`),
// so what has to be on the order is the decision, exactly as the decision wrote it. The
// remainder is priced at settle time as the decision less whatever the marker has moved past the
// base, so the base is the figure the hand refund is measured from and a settlement that lands
// after it is subtracted rather than absorbed into the payout. The write stamps the base the
// price used: the recorded decision base when the row carries one, and otherwise the settled
// marker as of this read - the same two operands, in the same order, that caseHandRefundPrice
// takes. When no base is recorded and the stamps are provable, the price's own fallback takes the
// marker as its baseline - the same operand this write falls back to - so the two agree; the arm
// skips only when the price answers unprovable, and then nothing is written at all.
import { caseHandRefundPrice } from "@packages/utils/order-status";
import { withRefundedMinor } from "./order-refund-record";
import {
  HOLDING_CASE_STATUSES,
  RESERVATION_HOLDING_REFUND_STATUSES,
} from "./case-release";
// The queue's own list, not a copy: what a person sees and what this arm records on have to be
// one list, or the queue can gain a state and leave this arm silent about a row it lists.
import { REFUND_QUEUE_STATUSES } from "./refund-queue-statuses";

export type RepriceResult = {
  /** The orders this call put a case's reservation back on, and for which case. */
  repriced: Array<{ orderId: string; caseId: string; amountMinor: number }>;
  /**
   * The orders it left alone, and why, so a reader is not left to infer it. `reason` is the
   * refusal's own token where it has one - the writer's three and the case guard's three -
   * and absent on the skips this arm decides for itself, whose `why` sentence is the whole
   * of the answer.
   */
  skipped: Array<{ orderId: string; why: string; reason?: string }>;
};

/**
 * The refusals that leave a reservation owed with nothing that writes it back.
 *
 * A refusal is not all one thing. `conflict` is a race the writer lost on every attempt,
 * `amount_above_total` is the order's own figures refusing the reservation, and `case_gone`
 * is the row this reservation was priced from having been deleted - in each of the three the
 * case decided a hand refund, the bank's money came back, and no route in the tree puts the
 * reservation back, so a person has to hear about it.
 *
 * The other three are answers, not gaps. `case_moved_on` and `case_decision_changed` say
 * somebody moved the case on purpose after the decision, and `nothing_left` says the decision
 * has already been settled since. A record on any of them would ask a person to undo a move
 * that was made deliberately, so they stay log lines.
 */
export const REPRICE_REFUSALS_A_PERSON_SEES: ReadonlySet<string> = new Set([
  "conflict",
  "amount_above_total",
  "case_gone",
  // The order already records the refund as owed to the buyer. It reads like an answer - the
  // row carries a state, so there is nothing to re-price - and for most states it is one. On
  // the two the refund queue lists it is not, and the two fail differently:
  //   - `manual_pending`: the queue's settle route refuses it outright ("A case owns this
  //     refund. Settle it from the case"), and that case route needs the case at
  //     `manual_pending`, which is the value that moved. The row is stranded: listed, and
  //     every action on it refuses.
  //   - `manual`: the queue's settle route does not refuse. It settles the row and never reads
  //     the case, so on a case that already records the payout as made this row is a second
  //     payment waiting for whoever works the queue. The record is what stops it.
  // Both are the divergence this arm cannot repair, and the second is the more urgent of the
  // two, so the skip carries a token and the caller records it rather than leaving the
  // obligation in a log line.
  "order_refund_already_queued",
]);

const OWED_AGAIN_NOTE =
  "A hand refund this order's case decided is owed again: the bank returned the payment through a chargeback, so the money this refund was written off against came back to the shop.";

const egp = (minor: number) =>
  `${(Math.max(0, Math.round(Number(minor ?? 0))) / 100).toFixed(2)} EGP`;

/**
 * One sentence for a refusal the writer returned, so the caller's log line is something a
 * person can act on rather than a reason token.
 *
 * The precondition refusals carry their own message. The writer's own three do not: they are
 * `nothing_left` and `amount_above_total`, which are the order's figures answering back, and
 * `conflict`, which is the write losing its compare-and-set on every attempt - the one a race
 * reaches, and the one that most needs to read as a race rather than as a bug in this arm.
 */
const describeWriteRefusal = (
  refusal: {
    reason: string;
    message?: string;
    alreadyRefunded?: number;
    remaining?: number;
  },
  figures: { decisionMinor: number; totalMinor: number },
): string => {
  if (refusal.message)
    return `the reservation was not recorded (${refusal.reason}): ${refusal.message}`;
  switch (refusal.reason) {
    case "conflict":
      // Two sources reach the caller as `conflict`: the order's guarded update returning zero,
      // and the exhausted retry after a write conflict - which can now be the case claim. So the
      // sentence names neither document, because either can be the one that moved. It ends where
      // the throw path's sentence ends - no route in the tree writes the reservation back -
      // because one arm cannot tell a person both that a hand route exists and that none does.
      return (
        "another write was landing on this order or on this case at the same time, on every attempt, " +
        `so nothing was recorded; the reservation of ${egp(figures.decisionMinor)} is still owed, and no route in the tree writes it back`
      );
    case "nothing_left":
      return (
        `the order has nothing left to refund: ${egp(refusal.alreadyRefunded ?? 0)} is already recorded against a total of ${egp(figures.totalMinor)}, ` +
        "so no reservation was put back"
      );
    case "amount_above_total":
      return (
        `the reservation of ${egp(figures.decisionMinor)} is more than the order has left (${egp(refusal.remaining ?? 0)} of ${egp(figures.totalMinor)}), ` +
        "so no reservation was put back"
      );
    default:
      return `the reservation was not recorded (${refusal.reason})`;
  }
};

/**
 * One sentence for a price that says this refund is not owed, so the caller's log line tells a
 * person what to do instead of handing them the discriminator. Same treatment as the writer's
 * refusals below: `covered` and `unprovable` are different answers to a person, and only one of
 * them is anything like finished.
 */
const describePriceRefusal = (
  price: ReturnType<typeof caseHandRefundPrice>,
  decisionMinor: number,
): string => {
  switch (price.kind) {
    case "covered":
      return (
        `the case's hand refund is already covered: ${egp(price.settledSinceDecisionMinor)} of the ${egp(decisionMinor)} decision has moved since it was decided, ` +
        "so there is nothing left to reserve"
      );
    case "unprovable":
      return (
        "the order's refund record cannot say how much has moved since the case decided, so a reservation cannot be priced from it; " +
        "a person has to read the order's refunds at the provider"
      );
    case "no_decision":
      return "the case decided no amount, so there is nothing to reserve";
    default:
      return `the case's hand refund cannot be priced as still owed (${price.kind}), so nothing was reserved`;
  }
};

export const repriceCaseRefundForReinstatedLoss = async (
  db: any,
  input: {
    /** The orders of the payment whose loss this reinstatement cleared. Never a scan. */
    orderIds: string[];
    /** The dispute being reinstated. Named so a log line can say which one. */
    disputeId: string;
    now?: Date;
  },
): Promise<RepriceResult> => {
  const now = input.now ?? new Date();
  const result: RepriceResult = { repriced: [], skipped: [] };
  const orderIds = [...new Set((input.orderIds ?? []).filter(Boolean))];
  if (orderIds.length === 0) return result;

  for (const orderId of orderIds) {
    const order = await db.orders.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        total: true,
        refundStatus: true,
        refundedMinor: true,
        refundSettledMinor: true,
        refundSettledBaseMinor: true,
        refundSettledAt: true,
        chargebackLostAt: true,
      },
    });
    if (!order) {
      result.skipped.push({
        orderId,
        why: "the order this decision names no longer exists",
      });
      continue;
    }
    // A loss still recorded on the row means this win did not clear it, and a reservation
    // put back under a standing loss is a hold over money the bank kept.
    if (order.chargebackLostAt) {
      result.skipped.push({
        orderId,
        why: "the order still records the chargeback loss, so this reinstatement did not clear it",
      });
      continue;
    }

    const orderCase = await db.order_cases.findFirst({
      where: { orderId, decidedAt: { not: null } },
      orderBy: { decidedAt: "desc" },
    });
    if (!orderCase) {
      result.skipped.push({
        orderId,
        why: "no case was ever decided on this order",
      });
      continue;
    }
    const caseRefundStatus = String(orderCase.refundStatus ?? "").trim();
    // The gap this fills is a row the close left with no refund state at all. A row that already
    // carries one is somebody else's answer - a queued refund, a hand refund somebody started, a
    // completed one - and re-pricing over it would be a second reservation on money that already
    // has a decision. It is judged here, with the case in hand, rather than before the case was
    // read: the two rows together are what tell apart a state this arm wrote itself on an earlier
    // delivery from one another path left behind.
    const refundStatus = String(order.refundStatus ?? "").trim();
    if (refundStatus) {
      // Most of these skips are answers and stay log lines: the money is back, a queued refund is
      // walking it, or the case is still waiting for the hand refund the order records - which on
      // a redelivery is the state this arm itself wrote, so a record there would send a person to
      // check work that was just done. `pending` is one of the answers: the queue's stuck-pending
      // arm settles through the same route once its attempts run out, with no case read, so that
      // row is not stranded. The divergence is the other one - the order queued for a hand payout
      // the queue lists while the case has moved off `manual_pending` - and what a person then
      // meets depends on the state: on `manual_pending` every action refuses, and on `manual` the
      // queue's own settle would pay a second time against a case that already records the payout.
      // That skip carries a token and the caller records it.
      const queued = (REFUND_QUEUE_STATUSES as readonly string[]).includes(refundStatus);
      const caseStillWaiting = caseRefundStatus === "manual_pending";
      result.skipped.push({
        orderId,
        why: `the order already carries a refund state ("${refundStatus}"), so there is no released reservation to put back`,
        ...(queued && !caseStillWaiting ? { reason: "order_refund_already_queued" } : {}),
      });
      continue;
    }
    if (caseRefundStatus !== "manual_pending") {
      result.skipped.push({
        orderId,
        why: `the case's refund is "${caseRefundStatus || "empty"}", not a hand refund still waiting to be sent`,
      });
      continue;
    }
    const decisionMinor = Math.max(
      0,
      Math.round(Number(orderCase.decisionAmountMinor ?? 0)),
    );
    if (decisionMinor <= 0) {
      result.skipped.push({
        orderId,
        why: "the decided case refunded nothing, so there is nothing to reserve",
      });
      continue;
    }

    // Same rule the close and the settle route apply before they release or pay: a pooled
    // figure is only attributable while one case holds the order. A second holding case
    // means no formula can say which part of the order's refunded total belongs to this
    // one, and a person settles the others first.
    const otherHolding = await db.order_cases.count({
      where: {
        orderId,
        id: { not: orderCase.id },
        OR: [
          { status: { in: [...HOLDING_CASE_STATUSES] } },
          { refundStatus: { in: [...RESERVATION_HOLDING_REFUND_STATUSES] } },
        ],
      },
    });
    if (Number(otherHolding) > 0) {
      result.skipped.push({
        orderId,
        why: "more than one case still holds this order's refund, so the amount it records as refunded cannot be attributed to this one",
      });
      continue;
    }

    const price = caseHandRefundPrice({
      status: order.refundStatus,
      decisionMinor,
      settledMinor: order.refundSettledMinor,
      settledBaseMinor: order.refundSettledBaseMinor,
      settledAt: order.refundSettledAt,
      decidedAt: orderCase.decidedAt,
    });
    if (price.kind !== "owed") {
      result.skipped.push({
        orderId,
        why: describePriceRefusal(price, decisionMinor),
      });
      continue;
    }

    const totalMinor = Math.round(Number(order.total ?? 0) * 100);
    if (totalMinor <= 0) {
      result.skipped.push({
        orderId,
        why: "the order records no total, so a reservation on it cannot be checked",
      });
      continue;
    }

    const written = await withRefundedMinor({
      orderId,
      amountMinor: decisionMinor,
      orderTotalMinor: totalMinor,
      // The two facts the branch above read, asked again inside the transaction: a refund
      // that started, or a loss that landed, between the read and this write makes the
      // reservation wrong, and a write that cannot see that would put a hold on a row
      // somebody else has since decided.
      precondition: async (tx: any) => {
        const fresh = await tx.orders.findUnique({
          where: { id: orderId },
          select: { refundStatus: true, chargebackLostAt: true },
        });
        if (String(fresh?.refundStatus ?? "").trim()) {
          return {
            reason: "refund_state_present",
            message:
              "the order carries a refund state that was not there when this was priced",
          };
        }
        if (fresh?.chargebackLostAt) {
          return {
            reason: "loss_still_recorded",
            message:
              "the order records the chargeback loss again, so no reservation is put back",
          };
        }
        // The other half, and the one this write was blind to. Everything the reservation is
        // priced from sits on the case row, and the case can move while the order sits still:
        // the case sweep, a close, an escalation stamp, a second decision. A reservation
        // written after that is one the settle route will not pay (`not_manual_pending`) and
        // the reopen will not release - it releases only from a case reading manual_pending -
        // so it would hold the shop's available figure with no route that takes it off. The
        // write therefore asks the case as well as the order, and each refusal carries its own
        // reason so a reader of the log can tell "the case moved" from "the order moved".
        const freshCase = await tx.order_cases.findUnique({
          where: { id: orderCase.id },
          select: { refundStatus: true, decisionAmountMinor: true },
        });
        if (!freshCase) {
          return {
            reason: "case_gone",
            message:
              "the case this reservation was priced from no longer exists",
          };
        }
        const freshCaseStatus = String(freshCase.refundStatus ?? "").trim();
        if (freshCaseStatus !== "manual_pending") {
          return {
            reason: "case_moved_on",
            message: `the case's refund is now "${freshCaseStatus || "empty"}" rather than a hand refund still waiting, so no reservation is put back`,
          };
        }
        const freshDecisionMinor = Math.max(
          0,
          Math.round(Number(freshCase.decisionAmountMinor ?? 0)),
        );
        if (freshDecisionMinor !== decisionMinor) {
          return {
            reason: "case_decision_changed",
            message: `the case now decides ${(freshDecisionMinor / 100).toFixed(2)} EGP rather than the ${(decisionMinor / 100).toFixed(2)} this reservation was priced from`,
          };
        }
        // The read above is a message; this is the condition. On MongoDB a transaction aborts
        // on a write-write conflict and not on a read-write one, and nothing in this tree asks
        // for a serialisable level, so a read inside the transaction protects nothing on its
        // own. What made that read safe until now is a property of the other writers - every
        // mover of order_cases.refundStatus writes the orders document under a guard in the
        // same transaction - and a future writer that moves the case without touching the order
        // would reopen the window with nothing to catch it. Claiming the case puts it in this
        // transaction's write set: a concurrent mover collides here, the transaction aborts,
        // `isWriteConflict` retries, and the retry re-runs this and refuses. It runs before the
        // increment, so a lost claim has written nothing at all.
        //
        // The where compares the value this arm READ, not the literal it compared the trimmed
        // read against. The pre-read trims (`String(refundStatus ?? "").trim()`), so a row
        // storing "manual_pending " passes it; a literal in the where would miss that row and the
        // refusal would then say the case no longer reads manual_pending, which is false - it
        // reads it, padded. Keying on the value read makes the claim's condition the same
        // condition the pricing used: one read, one comparison, one answer. case-decision.ts:1768
        // does the same for the same reason.
        //
        // The data writes the canonical literal, and that is a repair rather than a formality.
        // Every reader of this column matches it exactly: the settle route's gate is
        // `!== "manual_pending"` (case-decision.ts:497), the reopen's release is gated the same
        // way (cases.ts:1574), and a `{ in: ["manual_pending"] }` filter does not match a padded
        // row - so a padded case is invisible to all of them, and a reservation written over it
        // would hold money that no route can pay or release. Claiming on the value read and
        // writing the canonical value keeps the row matching the condition the pricing used and
        // gives it the value those readers can see. It is the one place in this arm where a
        // padded row is repaired instead of refused.
        //
        // What the write does not do is leave the row byte-identical: `order_cases` declares
        // `@updatedAt`, so the claim stamps that too. Nothing in the tree reads it (the only
        // `orderBy updatedAt` is on orders, case-sweep.job.ts:271), and when a later step refuses
        // by returning rather than throwing the transaction commits and the bump commits with it,
        // so "nothing was written" is true of the order and not literally of the case row.
        const claimed = await tx.order_cases.updateMany({
          where: {
            id: orderCase.id,
            refundStatus: orderCase.refundStatus,
            decisionAmountMinor: decisionMinor,
          },
          data: { refundStatus: "manual_pending" },
        });
        if (claimed?.count !== 1) {
          return {
            reason: "case_moved_on",
            message: `the case moved on between this reservation being priced and written: it no longer matches a hand refund of ${egp(decisionMinor)} still waiting on this order, so nothing was written`,
          };
        }
        return null;
      },
      write: async (tx: any) => {
        // The base the price used, and nothing else: the recorded decision base when the row
        // carries one, the settled marker at this read when it does not. That is
        // caseHandRefundPrice's own order of operands, so the row this write leaves prices at
        // settle time to the same figure the price above computed - a write that stamped the
        // marker while the price preferred a recorded base would pay the settlement twice, and
        // one that read the marker again inside this write would make the difference zero by
        // construction. Read from the row this arm priced from, which is also what
        // refund-cap-base-writes.spec.ts requires of every writer outside order-refund-record.ts.
        const settledBaseMinor = Math.max(
          0,
          Math.round(Number(order.refundSettledBaseMinor ?? order.refundSettledMinor ?? 0)),
        );
        await tx.orders.update({
          where: { id: orderId },
          data: {
            refundStatus: "manual_pending",
            refundOwedMinor: decisionMinor,
            refundSettledBaseMinor: settledBaseMinor,
            refundNote: OWED_AGAIN_NOTE,
            refundLastAttemptAt: now,
          },
        });
        return { caseId: orderCase.id };
      },
    });
    if (!written.ok) {
      // The reason is carried through rather than flattened: a precondition refusal is the
      // case or the order having moved, and the caller logs this line for a person to read.
      // The writer's own refusals arrive without a message, so they are described here from
      // the figures it does return - and `conflict` is described as what it is, a race the
      // writer lost three times, because it is the one a concurrent settlement actually
      // reaches and the one line a reader most needs to be able to act on.
      result.skipped.push({
        orderId,
        why: describeWriteRefusal(written, { decisionMinor, totalMinor }),
        // The token, alongside the sentence: the sentence is for the log, and the token is
        // what decides whether this refusal reaches a person as a queued record.
        reason: written.reason,
      });
      continue;
    }
    result.repriced.push({
      orderId,
      caseId: orderCase.id,
      amountMinor: decisionMinor,
    });
  }

  return result;
};
