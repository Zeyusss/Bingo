import type { Prisma } from "@prisma/client";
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
import {
  CASE_REFUND_CLOSE_REASON,
  caseRefundCloseReasonOf,
} from "@packages/utils/case-refund-close-reason";
import { withRefundedMinor } from "./order-refund-record";
import { recordOrderEventIn } from "./order-events";
import {
  HOLDING_CASE_STATUSES,
  RESERVATION_HOLDING_REFUND_STATUSES,
} from "./case-release";
// The queue's own list, not a copy: what a person sees and what this arm records on have to be
// one list, or the queue can gain a state and leave this arm silent about a row it lists.
import { REFUND_QUEUE_STATUSES } from "./refund-queue-statuses";
import { notifyBuyerRefundReinstated } from "./refund-notifications";
import { countOrderCasesWhere, readDecidedCases } from "./order-case-rows";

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

// What a case closed by a chargeback carries once a win hands the refund back. The reference
// is operator text a person reads on the case, and the close left it saying the bank returned
// the payment, which stops being the whole story the moment the row is owed again.
const RESTORED_AFTER_CHARGEBACK_REFERENCE =
  "owed again: the dispute that closed this case was won, so the bank returned the payment and this decision's refund is waiting to be sent";

const RESTORED_AFTER_CHARGEBACK_EVENT_NOTE =
  "The dispute that closed this case was won, so the bank returned the payment and the refund this decision records is owed again. Nothing has been paid yet: the case reads manual_pending and the refund queue lists it.";

/**
 * The claim missed after the order's increment had already run inside the transaction.
 *
 * Thrown rather than returned because the transaction has to roll back: a cap the writer refuses
 * and a case that moved are the same answer - nothing was written - and a returned refusal would
 * commit the increment and the case move together, leaving the case reading owed again over an
 * order that says there is nothing left to give. The arm catches this and records the refusal the
 * precondition would have returned.
 */
class CaseClaimLost extends Error {}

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

export type ReinstatedLossInput = {
  /** The orders of the payment whose loss this reinstatement cleared. Never a scan. */
  orderIds: string[];
  /** The dispute being reinstated. Named so a log line can say which one. */
  disputeId: string;
  now?: Date;
};

/**
 * Which case shape a pass is putting a reservation back for.
 *
 * `awaiting-hand-refund` is the case the loss left reading `manual_pending`: the reservation was
 * released and the decision is still standing, so the pass only writes the reservation back.
 *
 * `closed-by-chargeback` is the case the loss closed as `manual_settled` with
 * `refundCloseReason: chargeback_closed_without_payout`. The decision's amount is still on the
 * row and no money ever left, so a win has to take the case out of `manual_settled` before the
 * settle route can pay it - a different question from putting a reservation back, which is why
 * it is a second entry point rather than a branch of the first one's callers.
 */
type CaseShape = "awaiting-hand-refund" | "closed-by-chargeback";

const repriceForClearedLoss = async (
  db: any,
  input: ReinstatedLossInput,
  shape: CaseShape,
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
        // The figure this write replaces, so the event it appends can say what moved rather than
        // only what it moved to: a reader of the order's log is asking what changed.
        refundOwedMinor: true,
        chargebackLostAt: true,
        // The buyer this notice goes to, and nobody else: the restore is the one place in this
        // file that writes to a person rather than to a row.
        userId: true,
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

    // Read in both types the column holds, newest first: a decided case whose orderId is a
    // plain string is invisible to the typed filter, and this read is what decides whether the
    // reinstatement has a case to re-price at all. Any row with a decidedAt counts here - the
    // status table is the cancel route's question, not this one's.
    const [orderCase] = await readDecidedCases(db, orderId, (row) => row.decidedAt !== null && row.decidedAt !== undefined);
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
    // The shape decides which case the rest of this pass can put a reservation back on, and it is
    // asked after the order-state gate rather than before it: the gate's token depends on the case
    // having moved off manual_pending, so the case has to be in hand for it, and a row the gate
    // answers never reaches this question at all.
    if (shape === "awaiting-hand-refund") {
      if (caseRefundStatus !== "manual_pending") {
        result.skipped.push({
          orderId,
          why: `the case's refund is "${caseRefundStatus || "empty"}", not a hand refund still waiting to be sent`,
        });
        continue;
      }
    } else if (
      // Keyed on the structured column both closes write (case-decision.ts:703 for the admin's
      // chargeback close, :1743 for a decision that met a standing loss), never on the reference
      // sentence beside it, which is operator prose - the helper's own header says a money fact
      // must not be decided from it.
      caseRefundStatus !== "manual_settled" ||
      caseRefundCloseReasonOf(orderCase) !== CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout
    ) {
      result.skipped.push({
        orderId,
        why:
          caseRefundStatus === "manual_settled"
            ? "the case reads settled and nothing on it records a chargeback close, so a won dispute is not what closed it and this is not a refund a win hands back"
            : `the case's refund is "${caseRefundStatus || "empty"}", not a settled case a chargeback closed`,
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
    // Both types of orderId: a second holding case the typed read cannot see means no formula
    // can say which part of the order's refunded total belongs to this one.
    const otherHolding = await countOrderCasesWhere(db, orderId, (row) =>
      row.id !== orderCase.id && ((HOLDING_CASE_STATUSES as readonly string[]).includes(String(row.status)) || (RESERVATION_HOLDING_REFUND_STATUSES as readonly string[]).includes(String(row.refundStatus))),
    );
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

    type ReservationWrite =
      | { ok: true; result: { caseId: string }; refundedTotal: number; overTotal: boolean }
      | { ok: false; reason: string; message?: string; alreadyRefunded: number; remaining: number };
    let written: ReservationWrite;
    try {
      written = (await withRefundedMinor({
      orderId,
      amountMinor: decisionMinor,
      orderTotalMinor: totalMinor,
      // The two facts the branch above read, asked again inside the transaction: a refund
      // that started, or a loss that landed, between the read and this write makes the
      // reservation wrong, and a write that cannot see that would put a hold on a row
      // somebody else has since decided.
      precondition: async (tx: Prisma.TransactionClient) => {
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
          select: { refundStatus: true, decisionAmountMinor: true, refundCloseReason: true },
        });
        if (!freshCase) {
          return {
            reason: "case_gone",
            message:
              "the case this reservation was priced from no longer exists",
          };
        }
        const freshCaseStatus = String(freshCase.refundStatus ?? "").trim();
        if (shape === "awaiting-hand-refund") {
          if (freshCaseStatus !== "manual_pending") {
            return {
              reason: "case_moved_on",
              message: `the case's refund is now "${freshCaseStatus || "empty"}" rather than a hand refund still waiting, so no reservation is put back`,
            };
          }
        } else {
          // The same question for the shape this pass exists for, and the same answer if it
          // moved: a case a person settled by hand, or one whose close reason was cleared, is not
          // the row this refund was priced from.
          const freshCloseReason = caseRefundCloseReasonOf(freshCase);
          if (
            freshCaseStatus !== "manual_settled" ||
            freshCloseReason !== CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout
          ) {
            return {
              reason: "case_moved_on",
              message: `the case no longer reads as one a chargeback closed without a payout (it is "${freshCaseStatus || "empty"}"${freshCloseReason ? ` with reason "${freshCloseReason}"` : " with no close reason"}), so the refund is not put back`,
            };
          }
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
        // The read above is a message; the claim below, in the write, is the condition. A read
        // inside the transaction protects nothing on its own - see the claim for why.
        return null;
      },
      write: async (tx: Prisma.TransactionClient) => {
        // The precondition's read is a message; this claim is the condition. On MongoDB a
        // transaction aborts on a write-write conflict and not on a read-write one, and nothing
        // in this tree asks for a serialisable level, so a read inside the transaction protects
        // nothing on its own. Claiming the case puts it in this transaction's write set: a
        // concurrent mover collides here, the transaction aborts, `isWriteConflict` retries, and
        // the retry re-runs the precondition and refuses.
        //
        // The claim runs AFTER the increment, and that ordering is the point. Claimed before it,
        // a cap the writer refuses would return normally and commit the case move beside it: the
        // case would read owed again, the case log would say so, and the order would say there is
        // nothing left to give - a row the refund queue lists and the settle route refuses on its
        // first move.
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
        // The literal is written first and on its own, so this file's mover stays a write of
        // "manual_pending" for the scan that pairs every case refundStatus mover with an order
        // write (case-refund-status-movers-write-the-order.spec.ts). A ternary around the data
        // hid the write from that scan and took the site off its inventory.
        const claimData: Record<string, unknown> = { refundStatus: "manual_pending" };
        if (shape === "closed-by-chargeback") {
          // The row is owed again, so the two fields the close wrote to say why it owed nothing
          // stop describing it. Null is what the hand-settle and reopen paths write on a case
          // that is not a chargeback close any more.
          claimData.refundCloseReason = null;
          claimData.refundReference = RESTORED_AFTER_CHARGEBACK_REFERENCE;
        }
        const claimed = await tx.order_cases.updateMany({
          where:
            shape === "awaiting-hand-refund"
              ? {
                  id: orderCase.id,
                  refundStatus: orderCase.refundStatus,
                  decisionAmountMinor: decisionMinor,
                }
              : {
                  id: orderCase.id,
                  refundStatus: orderCase.refundStatus,
                  decisionAmountMinor: decisionMinor,
                  // The close reason this shape read, asked again. A case a person settled by hand
                  // in the meantime no longer carries it, so the claim misses and nothing is
                  // written over a payout that happened.
                  refundCloseReason: CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout,
                },
          data: claimData,
        });
        if (claimed?.count !== 1) {
          throw new CaseClaimLost(
            shape === "awaiting-hand-refund"
              ? `the case moved on between this reservation being priced and written: it no longer matches a hand refund of ${egp(decisionMinor)} still waiting on this order, so nothing was written`
              : `the case moved on between this refund being priced and written: it no longer reads as a settled case a chargeback closed for ${egp(decisionMinor)}, so nothing was written`,
          );
        }
        if (shape === "closed-by-chargeback") {
          // The close wrote an event saying the reservation was released, so without this the
          // case log would show it closing and then reading owed again with nothing between.
          await tx.case_events.create({
            data: {
              caseId: orderCase.id,
              at: now,
              actorType: "system",
              kind: "reopened",
              fromStatus: "manual_settled",
              toStatus: "manual_pending",
              amountMinor: decisionMinor,
              reasonCode: "chargeback_won",
              note: RESTORED_AFTER_CHARGEBACK_EVENT_NOTE,
            },
          });
        }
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
            refundOwedSource: "person",
            refundSettledBaseMinor: settledBaseMinor,
            refundNote: OWED_AGAIN_NOTE,
            refundLastAttemptAt: now,
          },
        });
        // The order's own log, in this transaction, because the columns above are not the only
        // place a person reads. The close released the reservation and appended `refund_released`
        // to the order's log; without this the log says the money came off and never says it went
        // back on, so an admin looking at the order sees a refund owed again with no fact that put
        // it there. `refund_committed` is the fold's existing word for exactly this - it adds to
        // `committedMinor` and answers `moneyState: "refund_pending"` - so this is the same fact
        // the decision's own reservation records (case-decision.ts:3043), not a second vocabulary.
        //
        // Keyed on the case and positioned at the row's version: a second loss-and-win cycle on the
        // same case re-prices the same figure, and a key built from the figures alone would find the
        // first event and append nothing while the column moved - the defect this row is about, one
        // level down. The version is the row's, read inside this transaction by the writer.
        //
        // `data: {}` because the columns are already written above; the append owns the log and the
        // projection, not the reservation.
        await recordOrderEventIn(
          tx,
          {
            orderId,
            kind: "refund_committed",
            actorType: "system",
            discriminator: `reprice-for-cleared-loss:${orderCase.id}`,
            position: "rowVersion",
            at: now,
            data: {
              amountMinor: decisionMinor,
              caseId: orderCase.id,
              window: "manual_pending",
              // The figure the row held before this write, so the log carries the movement rather
              // than a figure on its own: a row that was released to nothing reads as 0 -> the
              // decision, and a row that carried a stale figure reads as that figure -> this one.
              previousOwedMinor: Math.max(0, Math.round(Number(order.refundOwedMinor ?? 0))),
              // Which reinstatement this was, and on the shape a chargeback closed, the case's own
              // record of the loss the refund was cleared against.
              shape,
              ...(shape === "closed-by-chargeback"
                ? { clearedBy: CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout }
                : {}),
            },
          },
          { where: { id: orderId }, data: {} },
        );
        return { caseId: orderCase.id };
      },
      })) as ReservationWrite;
    } catch (error: any) {
      if (error instanceof CaseClaimLost) {
        // The transaction rolled back, so neither the increment nor the case move survives: the
        // case reads exactly as it did, which is what this refusal promises a reader.
        // The same shape the writer's own refusals take, so one reader sees one format and the
        // token stays in the sentence a person reads.
        result.skipped.push({
          orderId,
          why: `the reservation was not recorded (case_moved_on): ${error.message}`,
          reason: "case_moved_on",
        });
        continue;
      }
      throw error;
    }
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
    if (shape === "closed-by-chargeback") {
      // The row is owed again, and until this the buyer had only seen a dispute resolve against
      // them and a refund that never arrived. The claim inside is the decision path's own
      // (refundNotifiedAt unset), so a redelivery of this event says nothing twice; a failure here
      // is logged and never undoes the reservation, which is already committed.
      await notifyBuyerRefundReinstated({
        db,
        orderId,
        userId: (order as { userId?: string | null }).userId ?? null,
        amountMinor: decisionMinor,
        now,
      });
    }
  }

  return result;
};

/**
 * Put a hand refund's reservation back on a case the loss left reading `manual_pending`.
 *
 * This is the arm's original population, unchanged: the case still waits for a person, and the
 * reservation the close released is the only thing missing.
 */
export const repriceCaseRefundForReinstatedLoss = async (
  db: any,
  input: ReinstatedLossInput,
): Promise<RepriceResult> => repriceForClearedLoss(db, input, "awaiting-hand-refund");

/**
 * Hand back a refund that a lost chargeback closed as settled without a payout.
 *
 * The other shape the same event produces, and the one nothing in the tree repaired: a chargeback
 * closes the case as `manual_settled` with `refundCloseReason: chargeback_closed_without_payout`
 * (case-decision.ts:703 for the admin's close, :1743 for a decision that met a standing loss), the
 * buyer never receives the refund, and when the dispute is won the money comes back to the shop.
 * The tree states the rule in as many words at reconciliation-chargeback.ts:237 - "If the dispute
 * is won the refund is owed again, and this can be settled then" - and until now it could not be:
 * the arm skipped the case for not reading `manual_pending`, the settle route refused a
 * `manual_settled` row, and the reopen route refused while the loss stood and needs an admin to
 * re-decide the amount afterwards.
 *
 * So this moves the case back to `manual_pending` with its own decision amount, which is still on
 * the row, and writes the same reservation through the same writer with the same preconditions.
 * It is not a payout and it is not a second pricing path: the admin settles it from the refund
 * queue like any other hand refund, which is why the restore is safe to do without a person
 * asking for it. It does tell the buyer, through the same claim the decision path uses
 * (refundNotifiedAt, case-decision.ts:2482): a row that was already notified when the refund
 * needed a person says nothing here, and a row nobody told is told once.
 */
export const restoreCaseRefundClosedByChargeback = async (
  db: any,
  input: ReinstatedLossInput,
): Promise<RepriceResult> => repriceForClearedLoss(db, input, "closed-by-chargeback");
