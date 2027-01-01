import { isRefundState, stateOf } from "@packages/utils/refund-in-flight";
import type { Prisma } from "@prisma/client";
// Deciding a case, in one place, because three callers reach it: the admin route,
// the sweep that decides a silent seller, and an admin overriding a decided case.
//
// The order of operations is the whole point of this file:
//   1. an already-decided case answers with its own decision, so a double submit
//      and a retry after a timeout both get the same answer and no second refund;
//   2. the decision is claimed in Redis before any work, so two callers racing
//      cannot both reach the provider;
//   3. the decision is validated before the provider is called, so a bad amount
//      never becomes a refund;
//   4. the provider answers first, and only then is the case marked decided, with
//      the decision event written in the same transaction.
// A provider that fails, or answers that no money moved, leaves the case exactly
// where it was, with the failure recorded, so the same decision can be retried
// under the same key.
import {
  CASE_CHARGEBACK_CLOSE_DETAIL,
  CASE_CHARGEBACK_DECISION_REFERENCE,
  CASE_REFUND_CLOSE_REASON,
  caseChargebackRefundReference,
} from "@packages/utils/case-refund-close-reason";
import { LEDGER_DIRECTION } from "@packages/utils/seller-ledger";
import { handPayoutBlockedByDispute, lostChargebackProviderRefusal } from "@packages/utils/reconciliation-chargeback";
import { refundCapThisCancelQueues } from "./order-cancel";
import { refundCloseWrite } from "./refund-close-write";
import { caseHandRefundPrice, refundOwedReading } from "@packages/utils/order-status";
import {
  HAND_PAYOUT_REFERENCE_REQUIRED,
  handPayoutReference,
} from "@packages/utils/hand-payout-reference";
import { COMPLETION_REFUSED_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import {
  RELEASE_REFUSED_EARNING_UNKNOWN,
  RELEASE_REFUSED_FEE_ABOVE_KEPT,
} from "@packages/utils/release-refusal";
import { captureStateAtProvider } from "./payment-capture";
import prisma from "@packages/libs/prisma";
import { buyerRefundCopy, refundMethodFor } from "./buyer-refund-copy";
import { notifyAdminRefundNeedsManual, notifyAdminsRefundOutcomeUnconfirmed } from "./refund-notifications";
import redis from "@packages/libs/redis";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { claimLease, type Lease } from "@packages/libs/cron-lock";
import { unset } from "@packages/libs/mongo/unset";
import { stampedOrderStatuses } from "./reconciliation-statuses";
import { handPayableWithoutRead, resolveProvider } from "./payment-provider";
import {
  allocateDecisionLines,
  canTransition,
  caseDecisionRefundEventId,
  caseGeneration,
  caseRefundKey,
  takenMinorFromDecisions,
  validateDecision,
  type DecisionLineAllocation,
} from "./case-rules";
import {
  caseOrderHeldMessage,
  caseOrderRefusal,
  type CaseOrderRefusal,
  manualRefundNoticeClaimWhere,
  orderMarkClearWhere,
  orderOpenForACaseArms,
} from "./case-order-filters";
import { syncSellerLedgerInTransaction, syncSellerLedgerQuietly } from "./seller-ledger-write";
import { notifyBuyerHandPayoutRecorded } from "./refund-notifications";
import { orderReferenceOf } from "@packages/utils/order-number";
import { orderTotalMinorOf } from "@packages/utils/order-total-minor";
import { sellerClosedWithoutRefundMessage } from "./seller-chargeback-close-notice";
import {
  isDuplicateKey,
  refundRecordWhere,
  sameNumberAsRead,
  recordRefundedMinor,
  refundedMinorRefusal,
  refundStatusPromotion,
  recordRefundMovementIn,
  settledMarkerFor,
} from "./order-refund-record";
import { drainRefundObligation } from "./refund-obligations";
import { writeRefundedMinor } from "./refunded-minor-write";
import { recordOrderEventIn, recordOrderEventOnly } from "./order-events";
import { couponUseComesBackOnRefund, releaseOrderRedemptions } from "./coupon-claim";
import {
  HOLDING_CASE_STATUSES,
  RESERVATION_HOLDING_REFUND_STATUSES,
  reservationHoldingStatusClause,
  releaseOrderMoneyAfterCommit,
  releaseOrderMoneyIfLastCaseClosed,
} from "./case-release";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { driftStampFor } from "@packages/utils/payment-drift";
import { countOrderCasesWhere, readOrderCases, readOrderItemsEitherType } from "./order-case-rows";
import { handPayoutRecordedForOrder } from "./case-hand-payout";
import { HAND_PAYOUT_SECOND_CASE_MESSAGE } from "./case-refusal-messages";

const logger = createLogger("order-service");

const CLAIM_TTL_SECONDS = 60;

// How long the claim is extended for immediately before the provider call.
//
// The claim is what stops a second decision reaching the provider, and 60 seconds
// is not always enough: the refund path makes two provider calls, each with
// STRIPE_TIMEOUT_MS (4s) and one retry, so the pair's ceiling is about 17 seconds -
// and a slow provider, a GC pause or a retried transaction can push a decision past
// a minute. Two minutes is roughly seven times that ceiling. This constant is
// coupled to STRIPE_TIMEOUT_MS and STRIPE_MAX_RETRIES: if either grows, so must it.
const PROVIDER_CLAIM_MS = 2 * 60 * 1000;
const DECIDED_MARKER_SECONDS = 86_400;
// The marker a decision leaves names the round it recorded, not only that a decision happened. The
// round is `caseGeneration(reopenedAt)`: 0 for a case's first decision, the reopen instant in
// milliseconds for every decision after one. The prefix is what tells a marker apart from the claim
// lease's random token on the same key.
const DECIDED_MARKER_PREFIX = "decided:";
// The value a decision writes. Generation 0 - a case's first decision - writes the bare word, because
// that is what the code wrote before it tracked rounds, and a bare marker has to keep meaning the
// same thing through a deploy: a case that has never been reopened.
const decidedMarkerFor = (generation: number): string =>
  generation > 0 ? `${DECIDED_MARKER_PREFIX}${generation}` : "decided";

/**
 * The round a marker names, or null when the value is not a marker at all.
 *
 * A bare `decided` is generation 0: written by code that did not track rounds, which is exactly what
 * generation 0 means. A suffix that is not a number is not a marker this code wrote, and neither is a
 * lease's random token - both answer null, and null is never treated as stale.
 */
const generationOfMarker = (value: string | null): number | null => {
  if (value === null) return null;
  if (value === "decided") return 0;
  if (!value.startsWith(DECIDED_MARKER_PREFIX)) return null;
  const suffix = value.slice(DECIDED_MARKER_PREFIX.length);
  return /^\d+$/.test(suffix) ? Number(suffix) : null;
};

// Clear one named marker, as one step. One caller uses it: the claim, clearing a marker that names a
// round nobody is in any more. It compares the value before deleting, so it cannot take a live lease
// token with it - and the reopen no longer touches the key at all, so there is no second caller to
// keep that in step with.
const CLEAR_ONE_MARKER = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

/**
 * The buyer hears what their own case decided.
 *
 * Nothing else in this path reaches them: the decision is recorded, the money
 * moves, and without this the case closes silently. It says only what the code
 * did - a refund that was issued, an amount that is being settled, a replacement
 * that was agreed - and never promises a date. Best effort on purpose: a notice
 * that cannot be written must not turn a recorded decision into an error an
 * admin would retry.
 */
const tellBuyerAboutTheDecision = async (
  orderCase: { orderId: string; userId?: string | null },
  outcome: string,
  amountMinor: number,
  refundStatus: string,
  paymentMethod?: string | null,
) => {
  if (!orderCase.userId) return;
  const amount = (amountMinor / 100).toFixed(2);
  let title: string;
  let message: string;
  if (outcome === "replacement") {
    title = "Your case was decided: a replacement";
    message = "A replacement was agreed for this order. No money was refunded.";
  } else if (outcome === "no_refund") {
    title = "Your case was decided";
    // Decided, not closed: an admin can reopen a case on new facts, and telling
    // the buyer it is closed would make a later reopen look like a mistake.
    message = "Your case was reviewed and decided with no refund. It is on your order page.";
  } else if (refundStatus === "manual_settled") {
    // Nothing was sent, and the generic refund copy would say it was: it renders
    // "Your refund was issued" over a payment the bank has already taken back, or
    // "A refund of 500.00 EGP was agreed" with the decision's own figure left in.
    // The money came back through the bank, so this says only that and where the
    // decision is.
    title = "Your case was decided";
    message =
      "No refund was sent for this order. The payment was already returned to you through your bank, so there is nothing left to refund. You can see the decision on your order page.";
  } else {
    // The same words the cancellation and the reconcile job use, with this
    // path's own opening clause: a case decided an amount, and no order was
    // cancelled here. The title comes from the same place, so it cannot say a
    // confirmation is happening where nothing watches the refund. The follow-up
    // is "none" for that reason: no sweep re-checks a case's refund after the
    // decision and nothing tells the buyer when it confirms, so the wording
    // promises neither.
    const lead = `A refund of ${amount} EGP was agreed for this order`;
    // `unverified` is its own arm, not a fall-through to "refunded": nothing was sent, nobody read
    // the provider, and the settle route refuses the row. The buyer used to be told the refund was
    // being processed and would arrive inside the window the copy module names, which is the
    // opposite of the state and stops them chasing money nobody has sent. The window itself is not
    // retyped here: `refund-waiting-time-single-source.spec.ts` counts that literal across every
    // source file, and a comment is not a place the words may live.
    const copy = buyerRefundCopy[
      refundStatus === "manual_pending"
        ? "manual"
        : refundStatus === "pending"
          ? "pending"
          : refundStatus === "unverified"
            ? "unverified"
            : "refunded"
    ]({
      lead,
      followUp: "none",
      scope: "agreed",
      // A cash refund is handed over, so the closing line must not describe a
      // card statement.
      method: refundMethodFor({ paymentMethod }),
      // The two states above are the un-settled ones; anything else reaching this arm is a
      // refund the decision recorded as paid, which is the fact the completion words need.
      moneyBack: refundStatus === "refunded" || refundStatus === "manual_settled",
    });
    title = copy.title;
    message = copy.message;
  }
  try {
    await prisma.notifications.create({
      data: {
        title,
        message,
        creatorId: String(orderCase.userId),
        receiverId: String(orderCase.userId),
        redirect_link: `/order/${orderCase.orderId}`,
      },
    });
  } catch (error: any) {
    logger.warning(
      `Could not tell user ${orderCase.userId} that order ${orderCase.orderId} was decided: ${error?.message || error}`,
    );
  }
};

/**
 * The seller hears the same decision, because they are a party to it.
 *
 * The decision used to reach the buyer and nobody else: the seller learned that
 * money had been refunded on their order by finding it in their balance, with no
 * sentence saying why. The case is between the two of them, so both are told.
 *
 * Best effort on purpose, like the buyer's notice: a shop that cannot be read, or
 * a notice that cannot be written, must not turn a recorded decision into an
 * error an admin would retry.
 */
const tellSellerAboutTheDecision = async (
  orderCase: { orderId: string; shopId?: string | null },
  outcome: string,
  amountMinor: number,
  refundStatus: string,
  // The order's short number, when the caller has the row. It is what the seller's own
  // order page prints, so a notice naming the hex fragment would be the one screen that
  // names the order differently.
  orderNumber?: string | null,
) => {
  if (!orderCase.shopId) return;
  const ref = orderReferenceOf({ id: orderCase.orderId, orderNumber });
  const amount = (amountMinor / 100).toFixed(2);
  let title: string;
  let message: string;
  if (outcome === "replacement") {
    title = "A case on your order was decided";
    message = `A replacement was agreed for order ${ref}. No money was refunded.`;
  } else if (outcome === "no_refund") {
    title = "A case on your order was decided";
    message = `The case on order ${ref} was reviewed and decided with no refund.`;
  } else if (refundStatus === "manual_settled") {
    // The seller is reading this to find out what it means for their money, so it says
    // that as well as where the buyer's went: the debit this close writes is why the
    // sale stops counting.
    title = "A case on your order was decided";
    // Shared with the reconciliation close that records the same loss without a case in
    // front of it, so the shop is told one thing about one event on both paths.
    message = sellerClosedWithoutRefundMessage(orderCase.orderId, orderNumber);
  } else if (refundStatus === "manual_pending") {
    title = "A case on your order was decided";
    message = `A refund of ${amount} EGP was agreed for order ${ref}, and it is paid out to the buyer by hand. No action is needed from you.`;
  } else {
    title = "A case on your order was decided";
    message = `A refund of ${amount} EGP was agreed for order ${ref}. No action is needed from you.`;
  }
  try {
    const shop = await prisma.shops.findUnique({
      where: { id: String(orderCase.shopId) },
      select: { sellerId: true },
    });
    if (!shop?.sellerId) {
      logger.warning(`Case on order ${orderCase.orderId} was decided and its shop has no seller to tell.`);
      return;
    }
    await prisma.notifications.create({
      data: {
        title,
        message,
        creatorId: String(shop.sellerId),
        receiverId: String(shop.sellerId),
        redirect_link: "/dashboard/orders",
      },
    });
  } catch (error: any) {
    logger.warning(
      `Could not tell the seller of order ${orderCase.orderId} that its case was decided: ${error?.message || error}`,
    );
  }
};

export type DecideInput = {
  caseId: string;
  /** The admin, or "system" for the sweep. */
  actorId: string;
  actorType?: "admin" | "system";
  outcome: string;
  amountMinor?: number | null;
  /**
   * The order lines this decision gives back, by order_items id.
   *
   * Required for a partial refund and ignored for a full one, which names every
   * line because the whole order is coming back. See allocateDecisionLines for
   * why a refund is tied to lines at all (row 804).
   */
  lineIds?: string[] | null;
  reasonCode?: string | null;
  note?: string | null;
  /** Set by the sweep, so a case decided without a person says when. */
  auto?: boolean;
  now?: Date;
};

export type DecideResult =
  | {
      ok: true;
      alreadyDecided: boolean;
      amountMinor: number;
      refundStatus: string;
      /**
       * Set when the decision closed the case without sending anything because the
       * bank had already returned the buyer's money through a chargeback.
       */
      closedWithoutPayout?: "chargeback";
    }
  | { ok: false; code: 400 | 404 | 409 | 502; reason: string; message: string };

const claimKey = (caseId: string) => `case-decision:${caseId}`;

const toMinor = (total: number): number => Math.round(total * 100);

/**
 * The order could not be taken for this case, so this freeze did not happen.
 *
 * The claim has three ways to miss (row 1470): another case holds the mark, the order
 * is Cancelled, or its refund is pending. The class used to say the first one for all
 * three, which sent an admin reopening a legitimate case looking for a case that is
 * not there, so the reason travels with the error and each gets its own sentence.
 */
export class CaseOrderHeld extends Error {
  code = "CASE_ORDER_HELD";
  reason: CaseOrderRefusal;
  constructor(orderId: string, caseId: string, reason: CaseOrderRefusal = "closed") {
    super(caseOrderHeldMessage(orderId, caseId, reason));
    this.reason = reason;
  }
}

// Row 1133, split on 20 Dec into the two questions one predicate was answering at once.
//
// The predicate used to be `refundStatus !== "manual_pending"`, which names one value as "not
// moved" and reads every other value as moved. A value added to this vocabulary later would
// then be recorded as money moved without anyone deciding that it means that, so the values
// that do mean it are named here and everything else is not moved.
//
// The single predicate was then read by three sites that are not asking the same thing: whether
// a ledger row is written, whether the cap applies inside `recordRefundedMinor`, and whether
// `orders.refundSettledMinor` rises. The first two are about a refund existing and being owed;
// the third is about the money having left. `pending` sits on the wrong side of the third and
// the right side of the first two - the provider has accepted the refund and has not paid it
// out - so one set could only ever be wrong for one of them. Each question is named now, and
// the marker's question is the one that excludes `pending`.
//
// Deliberately not a refusal. These decide whether a ledger row and a refunded amount are
// written inside a decision that has already called the provider, so for a value nobody has
// classified the safe direction is to leave the money unrecorded rather than assert that it
// moved: an unrecorded payout is a row a person can add, while a refusal here aborts a decision
// mid-transaction, and a recorded payout that did not happen is the failure the old predicate
// wrote.
const REFUND_STATUSES_THAT_COMMITTED_MONEY = ["manual_settled", "refunded", "pending"] as const;
const REFUND_STATUSES_THAT_SETTLED_MONEY = ["manual_settled", "refunded"] as const;

/**
 * The refund exists and the order is owed or has paid it: the ledger row and the cap.
 *
 * `pending` is here because the provider has accepted the refund - the money is committed - and
 * the order is read as refunded from that moment for the cap and the ledger.
 */
/**
 * The sentence a `refund_over_total` case event carries, in one place.
 *
 * Two arms write this event - the decision's main path and its recovery - and they spelled the same
 * sentence twice. The cap then made both of them wrong in the same way: each printed
 * `recorded.refundedTotal`, which on a capped write IS the order's total, so the event said "80000
 * minor units is recorded against an order worth 80000" while claiming the order went past it. The
 * figures that do demonstrate it are the commitment the decision called for and how much of it is
 * past the order's value, and both ride the outcome now. One builder, so the third arm that writes
 * this event cannot reintroduce the sentence with the wrong figure in it.
 */
const refundOverTotalNote = (input: {
  orderId: string;
  /** What this arm did: "This decision", or the recovery's own words. */
  subject: string;
  committedRawMinor: number;
  pastTotalMinor: number;
  orderTotalMinor: number;
}): string =>
  `${input.subject} took order ${input.orderId} past its total: its refund called for ${input.committedRawMinor} minor units against an order worth ${input.orderTotalMinor}, so ${input.pastTotalMinor} of it is money that went back past the order's value. The money had already left, so it is recorded; a person should look.`;

export const refundCommittedByStatus = (refundStatus?: string | null): boolean =>
  (REFUND_STATUSES_THAT_COMMITTED_MONEY as readonly string[]).includes(String(refundStatus ?? "").trim());

/**
 * The money has left: `orders.refundSettledMinor`, which every hand payout is priced against.
 *
 * `pending` is not here. The provider has accepted the refund and has not paid it out, and no
 * lane appends a `refund_settled` event for it - so a marker counting it says the money left on
 * the same row whose own sentence says the refund cannot be confirmed, and prices a hand payout
 * as covered for money the buyer has not received. The replay reads the marker against the log,
 * so the two now agree on this arm instead of the log being reported as silent for every pending
 * decision.
 */
export const moneySettledByStatus = (refundStatus?: string | null): boolean =>
  (REFUND_STATUSES_THAT_SETTLED_MONEY as readonly string[]).includes(String(refundStatus ?? "").trim());

/**
 * The one writer of the frozen state. orders.fundsFrozenAt is what the refund,
 * cancel and reconciliation paths read, and the case row keeps its own record, so
 * both are written here together. Nothing else may set either field.
 *
 * Pass `tx` to join a transaction the caller already opened, which is how opening
 * a case freezes it in the same breath as creating it.
 */
export const setFundsFrozen = async (input: {
  orderId: string;
  caseId: string;
  frozen: boolean;
  now?: Date;
  tx?: any;
  /**
   * The sweep's freeze acts on a read taken earlier. With this set, the freeze is
   * written only while the case is still open and was never released, with the
   * count read; a miss returns false and writes nothing. Without it, a decision
   * landing in that window got its fundsReleasedAt erased by the freeze.
   */
  onlyWhileOpen?: boolean;
}): Promise<boolean> => {
  const now = input.now ?? new Date();
  const write = async (tx: Prisma.TransactionClient): Promise<boolean> => {
    if (!input.frozen) {
      // A release is guarded on the case still being past its open life, and the
      // count is read. The sweep decides to release from a read taken earlier, and
      // a reopen that commits after that read leaves an open case: clearing the
      // order's mark then, with nothing guarding it, left an open case unmarked,
      // and a released case keeps its own fundsFrozenAt, so nothing selects it
      // again. A miss means the case is open again and the mark is its own.
      const released = await tx.order_cases.updateMany({
        where: {
          id: input.caseId,
          OR: [{ status: { notIn: ["open", "awaiting_seller"] } }, { decidedAt: { not: null } }],
        },
        data: { fundsReleasedAt: now },
      });
      if (released?.count !== 1) return false;
      // The order's mark is cleared only while it is still this case's, or unset.
      // A miss means another case took the order; its mark is not this one's to
      // clear, and that is the order's right state.
      await tx.orders.updateMany({
        where: orderMarkClearWhere(input.orderId, input.caseId),
        data: { fundsFrozenAt: null, openCaseId: null },
      });
      return true;
    }
    if (input.onlyWhileOpen) {
      // The freeze direction mirrors the release. It self-heals when it goes wrong
      // (a decided case left marked is what the stale-mark query selects), but the
      // unguarded write clears fundsReleasedAt on a case that was released, which
      // erases the record until the next pass stamps it again.
      const taken = await tx.order_cases.updateMany({
        where: {
          id: input.caseId,
          status: { in: ["open", "awaiting_seller"] },
          AND: [unset("decidedAt"), unset("fundsReleasedAt")],
        },
        data: { fundsFrozenAt: now },
      });
      if (taken?.count !== 1) return false;
    } else {
      await tx.order_cases.update({
        where: { id: input.caseId },
        data: { fundsFrozenAt: now, fundsReleasedAt: null },
      });
    }
    // The freeze takes the order's mark the way the open path claims it: only
    // while it is unset or already this case's, with the count read. It used to
    // write openCaseId by id alone, so reopening a decided case on an order that a
    // newer case now held overwrote that case's mark and left two open cases on one
    // order - two decisions and two refunds. Every caller inherits the claim. A miss
    // throws, and inside the caller's transaction that rolls the case write back.
    const claimed = await tx.orders.updateMany({
      // The mark, and the same two refusals the open path's claim carries (row 1470):
      // a reopen takes an order's money for a case, so it asks whether the order can
      // still carry one. The release above deliberately does not - a refunding decision
      // leaves the order Cancelled and then releases, and refusing that would strand
      // every decided case behind a mark nothing can clear.
      where: {
        ...orderMarkClearWhere(input.orderId, input.caseId),
        AND: orderOpenForACaseArms(),
      },
      data: { fundsFrozenAt: now, openCaseId: input.caseId },
    });
    if (claimed?.count !== 1) {
      // Which arm missed, read from the row rather than guessed. The read is inside
      // the caller's transaction, so it sees the state the claim saw, and a client
      // that cannot answer it falls back to the sentence that names the three
      // possibilities instead of picking one.
      const state = await Promise.resolve()
        .then(() =>
          tx.orders.findUnique({
            where: { id: input.orderId },
            select: { status: true, refundStatus: true, openCaseId: true },
          }),
        )
        .catch(() => null);
      throw new CaseOrderHeld(input.orderId, input.caseId, caseOrderRefusal(state, input.caseId));
    }
    return true;
  };
  if (input.tx) return write(input.tx);
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => write(tx));
};

/**
 * The sentence both routes speak when a payment carries an unattributed refund.
 *
 * An admin refused from the hand-payout route and one refused from the issue-refund
 * route are in the identical situation, so they read one sentence. It is a constant
 * and not two literals for that reason: two copies drift apart, and the test in
 * case-decision.spec.ts asserts the two routes return the same string rather than
 * each returning its own, because two assertions is how two sentences survive.
 *
 * "Issued" and not "returned": a provider refund is not the buyer's money back in
 * their account, and this codebase has already been caught saying one for the other.
 * No shared suffix offering to settle the payment by hand either, because on this row
 * the hand-payout route is the one refusing - the suffix would point at a shut door.
 */
export const ORDER_REFUND_UNATTRIBUTED_MESSAGE =
  "This order's payment has a refund on it that could not be attributed to an order, so the amount still owed cannot be worked out. A refund has been issued and nothing on this order says how much of it belongs here. Nothing was written. Clear the unattributed refund on the order's case, which is what ends this state, or settle it at the payment provider.";

/**
 * The same state where there is no open case to clear the mark on - which is more than one state, and
 * the sentence has to be true of all of them.
 *
 * `openCaseId` is null on an order whose mark predates a case, and on an order whose case is already
 * decided: the release clears the column. "No open case to clear the mark on" is true of both, and
 * "no case" was not - it read as a claim about a case that exists on the decided order, which is the
 * row this wording was corrected for (#2906).
 *
 * Which of those states a caller means depends on the caller, so this does not claim one. The routes
 * pass the order they act on, and for them this is that order's mark. The queue row asks a wider
 * question: it hands over a case from another order on the payment when this order has none, and
 * names the several-cases state when there is more than one, so on the row this sentence is reached
 * only when the payment carries no case at all. Both readings are "no open case to clear the mark
 * on", which is why the wording says that rather than counting the cases.
 *
 * The provider half is the only way out in every one of those states, and it is the half that still
 * stands: nothing on the order says how much of the refund belongs to it, and a person reading the
 * provider's dashboard is what ends that.
 */
export const ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE =
  "This order's payment has a refund on it that could not be attributed to an order, so the amount still owed cannot be worked out. A refund has been issued and nothing on this order says how much of it belongs here. Nothing was written. Settle it at the payment provider: this order has no open case to clear the mark on.";

/**
 * Which of the two sentences a refusal speaks, chosen by the one fact that separates them: whether the
 * order the person is acting on carries an open case.
 *
 * Every route that refuses this mark reads this, and so does the queue row that lists it, so a person
 * meets one vocabulary at both surfaces instead of a screen and a route that disagree. The case is an
 * argument rather than something this reads off an order, because the caller is the only thing that
 * knows which case it means: a route acts on an order and passes that order's case, and the queue row
 * passes the case it resolved for the payment, which can sit on a different order. The choice is
 * not cosmetic: the longer sentence's exit is "clear the unattributed refund on the order's case", and
 * on an order with no open case that door does not exist - which is what a live row proved, a card
 * telling a person to clear a mark on a case the payment did not have.
 *
 * It keys on the order and not on the payment on purpose. The order is what a route acts on and what a
 * row displays, and a case on a sibling order of the same payment is not this route's door: telling a
 * person to clear the mark "on the order's case" when this order has none is the instruction being
 * removed, whichever other order on the payment carries one. The payment-wide question - which orders a
 * drifted payment's row is built from, and whether any of them can carry the clear - belongs to the
 * queue row that asks it, and is answered there.
 */
/**
 * The same state on a payment whose cases are more than one.
 *
 * A drifted payment is one fact about a payment, and a payment can carry several orders - which is
 * why its row is built from a representative at all. Two of those orders can each carry an open
 * case, and then the row has a real choice to make and no ground to make it on: either case would
 * clear the same payment-level mark, and the figure a person types is priced against the order the
 * case belongs to, so the two doors lead to different arithmetic. Picking one by id order would be a
 * page guessing about money, so this says the state instead and leaves the choice where it belongs,
 * with the person who knows which order the money is about.
 */
export const ORDER_REFUND_UNATTRIBUTED_MESSAGE_SEVERAL_CASES =
  "This order's payment has a refund on it that could not be attributed to an order, so the amount still owed cannot be worked out. A refund has been issued and nothing on this order says how much of it belongs here. Nothing was written. More than one order on this payment carries an open case, and this row cannot tell you which of them the refund belongs to, so clear the unattributed refund on the order it does belong to, or settle it at the payment provider.";

export const orderRefundUnattributedMessage = (openCaseId?: string | null): string =>
  openCaseId ? ORDER_REFUND_UNATTRIBUTED_MESSAGE : ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE;

/**
 * The same state on a payment whose only open case is on a sibling order.
 *
 * The refund queue's row is built from one order of a payment, and it hands over a case that can sit
 * on another order on that payment - the clear route derives its order from the case, so the sibling's
 * case is the door that ends this state. The shared sentence's exit says "clear the unattributed
 * refund on the order's case", and on this row "the order's case" is the row's own order, which is
 * the one the case is not on: a person reads a sentence pointing at their order and a control four
 * lines below pointing at a different one, and the control is right.
 *
 * So this says what the control says. The figure is bounded by the total of the order the case
 * belongs to (orders.ts, the queue row's own note on why the order number travels with the case),
 * which is why the number is in the sentence rather than left to the label: the sentence's job here
 * is to stop the two surfaces disagreeing, and an exit that names no order cannot do that.
 *
 * The number is an argument rather than a fourth constant. It is the row's fact, not this module's,
 * and the two forms are one sentence: a row whose case row carries no number gets the same sentence
 * without the identifier, because the alternative is an identifier-shaped hole in prose.
 */
export const orderRefundUnattributedElsewhereCaseMessage = (openCaseOrderNumber?: string | null): string => {
  const named = String(openCaseOrderNumber ?? "").trim();
  // Built by joining rather than by a template literal with a nested one inside it: this file is read
  // by checks that mask string literals, and a nested template is the shape that turns the rest of a
  // file into prose for them - which is how the movement census below went red on the first draft of
  // this sentence.
  const where = named
    ? "Clear the unattributed refund on that order's case, which is what ends this state - " +
      named +
      ", and a figure recorded there is measured against that order's total rather than this one's -"
    : "Clear the unattributed refund on that order's case, which is what ends this state - " +
      "a figure recorded there is measured against that order's total rather than this one's -";
  return (
    "This order's payment has a refund on it that could not be attributed to an order, so the amount still owed cannot be worked out. " +
    "A refund has been issued and nothing on this order says how much of it belongs here. Nothing was written. " +
    "The case that ends this state is on another order on this payment: " +
    where +
    " or settle it at the payment provider."
  );
};


/**
 * The event id a hand-settled refund's shop-side reversal is written under.
 *
 * One per decision, because an order can carry more than one hand-settled refund: a second
 * case on it, or this case reopened, decided again and settled again. Under one constant
 * for the order, the second settlement's reversal is offered under the first one's key,
 * the writer answers "already", its retry re-reads the rows, computes the same amount again
 * and hits the same key, and after three attempts the movement is recorded as a
 * reversal-unwritable refusal and dropped: the buyer is paid, the platform's cod_settlement
 * row is written, and the shop keeps money it no longer has.
 *
 * The case id is part of the key and not only the generation, because the reversal's key is
 * per order: a second case on the same order is still on generation 0, so a key of
 * `case-settled:0` would collide with the first case's row exactly as the constant did.
 *
 * Deliberately the same family as the decision path's own event id (:1951 and :2179), with
 * one difference said out loud: that one drops the suffix at generation 0
 * (`case-decision:<caseId>`) and appends only above it, while this one always writes `:0`.
 * Both are stable and distinct within their own family, so neither collides with the other;
 * the always-present suffix is kept here because it survives a future generation 0 that
 * means something, and because a key a reader can parse without a special case is worth
 * more than matching a shape that predates it.
 */
const caseSettledRefundEventId = (caseId: string, generation: number): string =>
  `case-settled:${caseId}:${generation}`;

/**
 * An admin confirms a cash payout actually happened. This is where the ledger row
 * for a manual refund is written, not at decision time: the decision recorded an
 * obligation, and this records the money leaving.
 *
 * The money it records is the decision less what the payment provider has settled
 * since this decision was made. A provider refund that lands after the decision raises
 * the settled marker and leaves the decision's reservation where it was, so the
 * decision amount alone is more than the buyer is still owed (row 1300). The money
 * that settled BEFORE the decision is not this obligation's: it is already out of the
 * cap the decision was given (case-rules.ts:352-364), and subtracting it would leave
 * the buyer short - which is why the marker is measured from the base the decision
 * recorded rather than from zero.
 */
/**
 * Whether the order's log carries a provider refund that reached the order's total.
 *
 * The charge.refunded guard refuses to stamp `refunded` on an order whose case a person is
 * working, so for those rows the provider's money is on the order's log and nowhere on the row.
 * The settle path reads it from there - the same `order_events` the webhook writes through
 * `recordProviderRefundSettledEvent` - rather than asking the provider again on the click that
 * records a payout.
 *
 * The question is the writer's own `full` flag, not a sum. `refund_settled` is appended by the
 * hand-payout lanes too, with the money a person paid, so adding the amounts up would count a
 * hand payout as the provider's money and close a case twice. `full` is set only where the
 * provider's refund took the marker to the order's total, which is the one fact this needs.
 * A partial provider refund carries `full: false` and leaves the case where it is: a remainder
 * is still owed and a person still has to settle it.
 */
const providerRefundReachedTotalOnTheLog = async (
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<boolean> => {
  const events = (await tx.order_events.findMany({
    where: { orderId, kind: "refund_settled" },
    select: { data: true },
  })) as Array<{ data?: { full?: boolean } | null }>;
  return (events ?? []).some((event) => event?.data?.full === true);
};

export const settleManualRefund = async (input: {
  caseId: string;
  adminId: string;
  reference?: string | null;
  /**
   * What this payment actually handed over, in minor units.
   *
   * Absent means the whole payable remainder, which is the behaviour every caller had
   * before the field existed, so a panel that sends no amount keeps working. Present is
   * bounded by what the row still owes - see the arm that reads it.
   */
  amountMinor?: number | null;
  now?: Date;
}): Promise<
  | { ok: true; closedWithoutPayout?: "chargeback" | "provider_refund" | "hand_payout_recorded" }
  | { ok: false; code: 400 | 404 | 409; reason: string; message: string }
> => {
  const now = input.now ?? new Date();
  // Row 1442. The reference as it will be stored: trimmed, and empty when there is no
  // usable one. Read once here so the two closes below print the same string the payout
  // branch writes - a field of spaces used to reach their sentences raw and print as
  // empty parentheses in a note a person reads months later.
  const reference = handPayoutReference(input.reference);
  const orderCase = await prisma.order_cases.findUnique({ where: { id: input.caseId } });
  if (!orderCase) return { ok: false, code: 404, reason: "not_found", message: "That case does not exist." };
  // Row 2077. The stored status is judged on its trimmed form, the way every other reader of
  // this column in the tree already judges it - `refundCommittedByStatus` trims, the decision's
  // own status clear trims (`refundStatusRead` in decideCase), and reopenCase's two arms that
  // read this column trim. This gate compared the raw string, so a row stored as "manual_pending "
  // was refused here for a status this screen does not know and could never be paid by any route:
  // the trim below is the same read the rest of the file does, not a widening of the five values.
  const refundStatusRead = String(orderCase.refundStatus ?? "").trim();
  if (refundStatusRead !== "manual_pending") {
    // Row 1133, and this one is consistency rather than a fix: the gate refuses everything
    // it does not name, so an unknown value here refuses a payout rather than recording one.
    // It is spelled out because the three sites further down this file read the same column
    // the other way round, and one predicate reading one way in four places is what the row
    // is about. The five values this column has are `manual_pending`, `manual_settled`,
    // `refunded`, `failed` and `unverified`; a sixth is refused for its own reason rather than as
    // "nothing waiting", so the person reading it knows the row needs a look rather than that the
    // case is already settled.
    const current = refundStatusRead;
    // `unverified` is written by the provider-failure record in this file, when the provider call
    // threw and nobody can say whether the money moved. It is named here rather than left to the
    // fallback below, because the fallback's sentence calls the value one this screen does not
    // know - and this is a value this screen writes. There is nothing to settle as paid either:
    // nobody confirmed the money moved, so the case is decided again rather than paid out twice.
    if (current === "unverified") {
      return {
        ok: false,
        code: 409,
        reason: "case_refund_unverified",
        message:
          "The last refund attempt could not be confirmed by the provider, so there is nothing here to settle as paid. Reopen the case and decide it again - deciding a decided case changes nothing. Nothing was written.",
      };
    }
    if (!["manual_settled", "refunded", "failed"].includes(current)) {
      return {
        ok: false,
        code: 409,
        reason: "unrecognised_case_refund_status",
        message: `This case's refund status (${current || "empty"}) is not one this screen knows, so there is no cash refund it can settle. Nothing was written.`,
      };
    }
    return {
      ok: false,
      code: 409,
      reason: "not_manual_pending",
      message: "This case has no cash refund waiting to be settled.",
    };
  }
  const amountMinor = orderCase.decisionAmountMinor ?? 0;
  // The key of the decision that created this obligation, not the case's current
  // generation: a case decided, reopened and then settled must write under the
  // decision's key, or a later legitimate settlement collides with it. The generation is
  // named once here because the seller's reversal below is keyed on it too.
  const generation = caseGeneration(orderCase.reopenedAt);
  const key = orderCase.refundKey || caseRefundKey(input.caseId, generation);
  // The movement this payment is, for the writers that key a row on it: the ledger row below,
  // the seller's reversal and the order's log. A part payment followed by the remainder is two
  // movements, and one id for two movements is how a second refund loses its record - the
  // seller-ledger writer's own comment records that failure under the constant it replaced.
  const settleEventId = `${caseSettledRefundEventId(input.caseId, generation)}:${reference}`;

  // The decision recorded this amount as a reservation before the payout, so the
  // cap was already applied there and the money is already on the order. Settling
  // confirms it: it writes the ledger row and checks the reservation is still on
  // the order, and it must not add the amount a second time or the order would be
  // recorded twice for one payout.
  const order = await prisma.orders.findUnique({ where: { id: orderCase.orderId } });
  if (!order) return { ok: false, code: 404, reason: "order_missing", message: "The order this case is about no longer exists." };
  // A decision that refunded nothing has no hand payout to record - but on an order the provider
  // has already refunded there is still a close, and the close arm inside the transaction is what
  // performs it. This gate used to return before that arm, so the arm was unreachable for exactly
  // the rows the panel points at it: the panel offers "close without a hand payout" for a refunded
  // order, the route answered `no_amount`, and the case could never leave the refund queue.
  //
  // The predicate is the order's own refunded state, which is the same read the provider arm below
  // uses, and this gate decides only whether to refuse - never to close. The close arm re-reads
  // `fresh?.refundStatus` inside the transaction and that read stays the authority: a row that
  // moves between here and the commit keeps the transaction's answer, which is why the guard below
  // exists as well.
  const providerPaidThisRefund = stateOf(order.refundStatus) === "refunded";
  if (amountMinor <= 0 && !providerPaidThisRefund) {
    return { ok: false, code: 409, reason: "no_amount", message: "This decision refunded nothing." };
  }
  // A chargeback outranks this payout. The dispute handler leaves a queued refund's
  // status alone so a won dispute can resume it, which means this case can still read
  // "manual_pending" while the payment is disputed - and once the bank has taken the
  // money, a hand payout here pays the buyer twice and the seller's wallet once. The
  // refusal names the dispute rather than guessing its outcome: won, the refund is
  // owed again and this settles; lost, the bank already returned the money and no
  // hand payout is owed on it.
  // A lost dispute is not a refusal: the bank returned the buyer's money, so the
  // refund did happen and the case can close on that. What it must not leave behind
  // is the reservation, which claims money this order never paid out. The refusal is
  // for the open dispute, where nobody knows yet.
  const disputeBlock = handPayoutBlockedByDispute(order as any);
  if (disputeBlock.blocked && !disputeBlock.lost) {
    return { ok: false, code: 409, reason: "chargeback_dispute", message: disputeBlock.message };
  }
  // The read the order route performs before a hand payout, for the same reason it performs it:
  // `manual_pending` says nothing about whether the provider already sent the money. Before the
  // reason survived this boundary, every such row was written with no reason at all, so the rows
  // already in the database cannot be reclassified - the only thing that can settle them safely is
  // asking the provider now. Read-only by construction: refundAtProvider has no repair path and
  // cannot send a refund, which is what makes it safe on the click that records a payout.
  // It runs below the dispute arm, not above it, for two reasons that are both about which
  // sentence a person should read first. A disputed order has a specific next step - the bank
  // decides, and a won dispute makes the refund payable again on this path - and the generic
  // "the provider holds a refund" would hide it. And an order that already reads `refunded` was
  // closed by the provider: that arm below closes the case as `provider_refund`, so reading the
  // provider first would refuse the very close it exists to perform.
  // The third arm this answers before is the payment-level drift guard, which is read inside the
  // transaction below and so cannot be hoisted above this call: that read has to be the one the
  // commit sees, or a drift landing mid-decision is paid over. A row that is both stamped and
  // unreadable therefore meets this sentence first and the drift sentence after the provider
  // answers, which is pinned in payment-drift-holds-case.spec.ts so the order is a decision rather
  // than an accident of where the two reads live.
  if (order.paymentIntentId && !providerPaidThisRefund) {
    let providerState: "succeeded" | "inflight" | "none" | "unknown" = "unknown";
    try {
      const { refundAtProvider } = require("./processRefund") as typeof import("./processRefund");
      const reading = await refundAtProvider({
        id: order.id,
        paymentMethod: order.paymentMethod ?? null,
        paymentIntentId: order.paymentIntentId,
        total: order.total ?? 0,
      });
      providerState = reading.state;
    } catch {
      // Unknown is not "none": nothing is recorded on a guess.
      providerState = "unknown";
    }
    if (providerState !== "none") {
      return {
        ok: false,
        code: 409,
        reason: "provider_refund_unsettled",
        message:
          providerState === "unknown"
            ? "The payment provider could not be read, so nothing was written: a hand payout here could pay a buyer the provider has already refunded. Check the provider, then try again."
            : "The payment provider holds a refund for this order, so nothing was recorded as paid by hand. If it went back, close this case on that refund rather than paying it twice.",
      };
    }
  }
  let refusal: any = null;
  // Which arm closed the case without paying, so the screen can say what happened.
  // The two are different stories to a person and to a seller: the provider paid
  // the refund, or a person had already paid it by hand and this is a second try.
  let closedWithoutPayout: "chargeback" | "provider_refund" | "hand_payout_recorded" | undefined;
  // The money this settlement actually paid by hand, held out of the transaction so the buyer's
  // notice below can be sent once the payout has committed. Zero on every close that pays nobody.
  let payoutRecordedMinor = 0;
  // Two admins settling the same refund at the same time both find the hold and
  // both insert the ledger row. Mongo does not report the loser as a duplicate
  // key: both transactions see the row absent, the first to commit wins, and the
  // other is aborted at commit as a write conflict. So the conflict is read the
  // same way a duplicate is - by looking for the row the other settle wrote - and
  // only a conflict that left no row is retried.
  //
  // The key carries the payment's reference, so the question this probe asks is the one the
  // insert answers: has THIS payment already written a row. A decision can owe two payments -
  // a part of it handed over now and the rest later - and a key on the decision alone made the
  // second one a duplicate of the first before it reached any money code, which is the
  // one-way door this shape exists to keep open.
  //
  // The pair, not a prefix: the unique index is on the whole `idempotencyKey`, and `caseId`
  // carries its own index, so this is the same question at the same cost.
  //
  // The null arm is not a supported shape and the insert never sees it: a payout with no usable
  // reference is refused at HAND_PAYOUT_REFERENCE_REQUIRED, above the insert. It is here because
  // the probe is asked from the catch as well, and with no reference there is no row of this
  // payment's to find.
  const settleRowKey = reference ? `${key}-settled-${reference}` : null;
  const settledAlready = async () =>
    settleRowKey
      ? Boolean(
          await prisma.ledger_entries.findFirst({
            where: { caseId: input.caseId, idempotencyKey: settleRowKey },
          }),
        )
      : false;
  const alreadySettled = {
    ok: false as const,
    code: 409 as const,
    reason: "already_settled",
    // The reference it matched, named: nothing validates a reference, so two genuine
    // instalments both typed "cash" collide, and an operator who has just handed over money a
    // second time must not read "already settled" as "your payment was recorded".
    message: reference
      ? `A cash refund under reference ${reference} is already recorded on this case, so nothing more was written. If this is a separate payment, record it under its own reference.`
      : "This cash refund has already been settled, so nothing more was written.",
  };
  for (let attempt = 1; ; attempt++) {
  try {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const fresh = await tx.orders.findUnique({
      where: { id: orderCase.orderId },
      select: {
        refundedMinor: true,
        // Row 2035: the release below is guarded on the status this row carries, so it has to
        // be in this projection too - read here rather than outside the transaction for the
        // same reason as the stamps below, so a refund landing mid-transaction is seen by the
        // write. (It was already selected for the guards above; the comment says why the
        // release depends on it.)
        refundStatus: true,
        // The cap this decision was set against. Read here because the guard below refuses a
        // decision larger than it, and a guard against a column the read does not select reads
        // undefined and passes - the same defect the comment on the two columns under this one
        // describes, pointing at the figure that decides whether to pay at all.
        refundOwedMinor: true,
        // The two columns the payout below is priced from: what has gone back to the
        // buyer, and the figure it stood at when this decision wrote its cap. They are
        // in this projection because a guard against a column the read does not select
        // reads undefined and passes: the payout then goes out at the full decision
        // amount with every test green.
        refundSettledMinor: true,
        refundSettledBaseMinor: true,
        // When the money last moved, which is what prices a row written before the
        // base existed: a settle stamped after the case was decided means some of it
        // landed after the decision, and that row cannot be priced at all.
        refundSettledAt: true,
        // The case the sentence is chosen by: the refusal above names "the order's case" only
        // where this order carries an open one, and the other sentence where it does not. A
        // guard against a column this read does not select reads undefined and picks the
        // provider sentence on a row that does have a case, which is the same defect pointing
        // the other way.
        openCaseId: true,
        // The mark the webhook leaves when a refund on this payment could not be placed
        // on any order. Read inside the transaction for the same reason the dispute
        // stamps below are: the webhook sets it at any moment, so a check made before
        // the transaction opened is a check about a row that may have changed, and a
        // mark that arrives mid-transaction must refuse the payout rather than be paid
        // over. Without it in this projection the guard below reads undefined and
        // passes, which is the defect it exists to close.
        refundUnattributedAt: true,
        // The payment the drift is about. The mark is one fact about one payment, and it is stored
        // on the payment; this projection carries the key the row is read by, inside the same
        // transaction and for the same reason.
        paymentIntentId: true,
        // Read inside the transaction as well as before it. The guard above is a
        // read outside, and a chargeback landing between the two would settle a
        // payment the bank had just taken back - on the one row where the money is
        // already gone. A conflicting write to this document aborts the commit and
        // the retry re-reads it here.
        needsReconciliationAt: true,
        reconciliationReason: true,
        reconciliationKind: true,
        chargebackLostAt: true,
        chargebackLostMinor: true,
      },
    });
    // The payment-level drift, read inside the transaction: the charge.refunded handler stamps the
    // payment at any moment, so a check made before the transaction opened is a check about a
    // payment that may have changed. An order row can also still carry the mark during the
    // migration, and either one is the same situation to a reader - money went back that no order
    // describes - so both hold the decision.
    const driftOnPayment = (fresh as any)?.paymentIntentId
      ? await tx.payment_drifts.findUnique({
          where: { paymentIntentId: (fresh as any).paymentIntentId },
          select: { clearedAt: true, providerMinor: true, recordedMinor: true },
        })
      : null;
    const paymentDrifted = Boolean(driftOnPayment && !driftOnPayment.clearedAt);

    const disputeInside = handPayoutBlockedByDispute(fresh as any);
    if (disputeInside.blocked && !disputeInside.lost) {
      refusal = { reason: "chargeback_dispute", message: disputeInside.message };
      return;
    }
    if (disputeInside.blocked && disputeInside.lost) {
      // The dispute was lost: the bank took the money back to the buyer, so the
      // refund did happen and this closes on that sentence. The reservation is what
      // cannot survive - decideCase wrote the case's amount on the order as money
      // refunded before anything was paid, and nothing was paid by us. Left there it
      // claims a payout nobody made and poisons the arithmetic of every later case
      // on this order. Released by the amount the decision reserved, floored at what
      // the order records - the floor is not a comparison against the total and is
      // unreachable in the states this path accepts; it is the answer to an order that
      // records less than the decision reserved, so the field can never go negative.
      // Releasing a pooled figure is only honest when this case is the order's only
      // one still holding money. refundedMinor is the order's running total: with a
      // second case holding a reservation, releasing "this case's amount" takes it
      // out of a figure that also holds the other case's money, and that case's
      // refund then disappears from the field its own settle route guards on. No
      // formula can say which part of a pooled number belongs to this case, so the
      // state is refused to a person instead of guessed at.
      // Both types of orderId, and both halves of the holding question: a case the typed read
      // cannot see is a second case holding money, which is what the pooled figure refuses over.
      const otherHolding = await countOrderCasesWhere(tx, orderCase.orderId, (row) =>
        row.id !== input.caseId && ((HOLDING_CASE_STATUSES as readonly string[]).includes(String(row.status)) || isRefundState(row.refundStatus, RESERVATION_HOLDING_REFUND_STATUSES)),
      );
      if (Number(otherHolding) > 0) {
        refusal = {
          reason: "reservation_not_attributable",
          message:
            "This order has more than one case still holding its refund, so the amount it records as refunded cannot be attributed to this one. A case counts whether it is still open or it still has a refund reserved on it, so a closed case with a reservation counts too. Nothing was written: releasing it here could take another case's reservation with it. Settle or close the other case first, then close this one.",
        };
        return;
      }
      closedWithoutPayout = "chargeback";
      const reserved = Math.max(0, Math.round(Number(fresh?.refundedMinor ?? 0)));
      // A floor, not a comparison: with the guard above, reserved is this case's own
      // reservation, so the min only answers an order that records less than the
      // decision reserved. It never reads the order's total.
      const release = Math.min(reserved, amountMinor);
      await tx.order_cases.update({
        where: { id: input.caseId },
        data: {
          refundStatus: "manual_settled",
          refundReference: caseChargebackRefundReference(reference),
          // The structured fact the seller's card reads, because the reference beside it is
          // operator prose and the order's own status is cleared by this same transaction.
          refundCloseReason: CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout,
        },
      });
      await tx.case_events.create({
        data: {
          caseId: input.caseId,
          at: now,
          actorType: "admin",
          actorId: input.adminId,
          kind: "refund_settled",
          amountMinor,
          note: `Not paid by hand: ${CASE_CHARGEBACK_CLOSE_DETAIL}. The reservation this decision recorded is released, so the order no longer counts it as refunded.`,
        },
      });
      // Row 2035: the write that lowers the figure is guarded on the status it is a
      // reservation in. A row the provider has refunded carries refundedMinor as money that
      // went back, and netRevenueOf prices a "refunded" row from it before it looks at the
      // settled marker - so lowering it there is a revenue increase on every reader that
      // prices through it, and nothing else in this arm asks the order's own status: the
      // gate above asks the case's. The set is the code's own list of states a reservation
      // can sit in, so a value added later is refused until someone decides it belongs.
      // A zero count is not a no-op: it throws below, which is the point.
      // The same floor the shared release applies, for the same reason: `release` can equal the
      // whole reservation, and a reservation that contains provider money which settled inside
      // the decision's lifetime may not be taken below what actually moved.
      const movedMinor = Math.max(0, Math.round(Number(fresh?.refundSettledMinor ?? 0)));
      const committedAfterRelease = Math.max(reserved - release, movedMinor);
      // The figure this write leaves on the row, priced by the shared close write (row 4,439): a
      // reservation that came off a row whose refund is real leaves the money priced.
      const refundClose = refundCloseWrite({
        refundedMinor: committedAfterRelease,
        refundSettledMinor: fresh?.refundSettledMinor ?? null,
      });
      const released = await tx.orders.updateMany({
        where: {
          id: orderCase.orderId,
          refundedMinor: reserved,
          ...sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor),
          refundStatus: reservationHoldingStatusClause(fresh?.refundStatus),
        },
        // The status moves with the figures, so the order stops carrying a stale
        // `manual_pending` token. It is not a queue leak: the order-side queue arm excludes
        // a recorded loss (`chargebackLossAbsentWhere`, orders.ts:5898-5912), and the case
        // arm drops the row the moment this transaction writes the case `manual_settled`.
        // What the stale token does is misdescribe the order to every other reader of the
        // column, and it leaves the row in a state the settle and reopen routes both refuse.
        // On a loss recognised by amount alone, the seller's card reads the held row with no
        // cap as unpriced and says a person is needed, on a case that is now settled; a row
        // carrying `chargebackLostAt` takes the card's lost-chargeback arm before it reaches
        // that, so the narrower shape is the one this names.
        //
        // Null is the state the sibling lost-chargeback close leaves, and the honest one
        // here: nothing is owed to the buyer and nothing was paid by us. It is not
        // "refunded", which would claim a refund we made and would be priced from
        // `refundedMinor` by readers using netRevenueOf.
        //
        // The notice stamp goes in the same write. It is per entry into "manual_pending",
        // and this transaction is the end of that entry: left set, the next entry into
        // "manual_pending" would not notify anyone, because the claim at :2345-2353 only
        // matches an unset stamp. The hand-payout settle clears it in its own compare-and-set
        // ahead of its status write (:1001-1016) because that write changes the value the
        // clear matches on; here the guarded write below is the one that changes it, so one
        // write covers both.
        data: {
          refundedMinor: committedAfterRelease,
          // The refund status through the shared close write, so a figure that really moved keeps
          // the status that makes it priced: nulling `refundStatus` on a row whose `refundedMinor`
          // is above zero is what credited the seller for money that went back to the buyer (row
          // 4,439). No provider marker here - this close recorded the refund itself, so no provider
          // was asked and none disagreed. The status is spelled here rather than spread from the
          // helper for the reason that file states: a spread status is a write neither refund
          // census can see.
          ...(refundClose.keepsStatus
            ? { refundStatus: "refunded", refundSettledMinor: refundClose.settledMinor }
            : { refundStatus: null }),
          // The obligations this release ends, as this arm has always ended them: the cap, the base
          // the cap was priced from, and the sentence. Only the status and the settled figure are
          // the helper's to decide.
          refundOwedMinor: null,
          refundSettledBaseMinor: null,
          refundNote: null,
          refundNotifiedAt: null,
        },
      });
      if (released.count !== 1) {
        throw new Error(
          "the order this cash refund belongs to is no longer in the state the case recorded, so nothing was settled",
        );
      }
      // The reservation came off, so the order's log says so: the fold's committed figure is the
      // sum of the commitments less every release, and this is the release. The movement is what
      // the write above actually took, not what the arm asked for - the floor at the marker can
      // hold part of it back, and the log has to say what moved. Keyed on the decision, the same
      // id the commit side wrote, so a retried transaction finds its row rather than appending a
      // second release.
      await recordRefundMovementIn({
        tx,
        orderId: orderCase.orderId,
        movementMinor: committedAfterRelease - reserved,
        discriminator: `${caseDecisionRefundEventId(input.caseId, generation)}:released:lost`,
        actorType: "admin",
        actorId: input.adminId ?? null,
      });
      // The seller's loss, and this close is the only thing that can carry it. The
      // dispute handler leaves a queued refund's status alone, so it never marks this
      // order "disputed" and its own sync derives no chargeback movement from it; the
      // writer derives the debit from the loss this close has just recorded on the
      // order, and its key is one per order, so an order the handler did sync already
      // has the row and this writes nothing. In the transaction, like every other
      // movement here: the reservation stops at this commit and the debit lands at it.
      await syncSellerLedgerInTransaction(orderCase.orderId, tx, { refundEventId: "chargeback-lost" });
      return;
    }
    if (stateOf(fresh?.refundStatus) === "disputed") {
      // The dispute outranks this payout, and it outranks the reservation refusal
      // below: the cause is the bank taking the payment back, and a sentence about a
      // 0.00 remainder would name the effect instead. The guard above covers a
      // dispute that left its reconciliation stamp; this covers an order carrying
      // "disputed" without one, so the refusal does not depend on two writes having
      // landed together. A case in an open dispute is not closable by hand on
      // purpose: its way out is the bank's decision, and a win clears the stamp so
      // the refund is payable again on this path.
      refusal = {
        reason: "chargeback_dispute",
        message:
          "This order's payment is in a chargeback dispute, so the money may already be back with the buyer. Nothing was written. The case settles when the bank decides: if the dispute is won the refund is payable again on this path.",
      };
      return;
    }
    // The provider's own refund is evidence even when the row does not carry the stamp: the
    // charge.refunded guard refuses to stamp a row whose case a person is working, so the money
    // sits on the order's log and nowhere on the row. Read it from that log, and only when it
    // covers the order in full - a partial provider refund leaves a remainder a person still has
    // to settle, and closing on it would mark money paid that was not.
    const providerPaidInFull =
      stateOf(fresh?.refundStatus) !== "refunded" &&
      (await providerRefundReachedTotalOnTheLog(tx, String(orderCase.orderId)));
    if (stateOf(fresh?.refundStatus) === "refunded" || providerPaidInFull) {
      // The money is already back with the buyer, so a hand payout here would pay
      // them twice. The charge.refunded webhook closes a fully settled refund over a
      // case's row on purpose - the money is back, and leaving the row to the case
      // would invite a hand payout on top of a provider refund - so a person opening
      // the case afterwards finds the row moved. In both cases the guarded write
      // below would match nothing, and throwing there would leave a case that can
      // never be settled: the row will not be "manual_pending" again.
      //
      // Two different things leave an order "refunded", and the note has to say
      // which, because to a seller they are different stories. A hand payout writes
      // a cod_settlement row on the platform account for this order in the same
      // transaction that moves the order to "refunded", so a row carrying one was
      // paid by a person and this second settlement would be a double payout. The
      // seller's own COD settlement is written on the seller account, which is what
      // keeps the two apart. With no such row, the provider paid.
      const paidByHand = await handPayoutRecordedForOrder(tx, String(orderCase.orderId));
      if (paidByHand) {
        // The read above matches the payout by order and entry type, not by the case it paid,
        // so it can only say that this order was paid by hand - not which of its cases that
        // transfer settled. With a settled case already there, this one cannot be closed as
        // "already paid" without asserting which case the transfer paid. A person is asked
        // instead, and the amounts are deliberately not compared: a guess that balances on the
        // day the figures line up is worse than no check.
        //
        // The row does carry a caseId when this route writes it, so the question could be put
        // to the ledger by filtering on it. That is not done here: allowing a second hand
        // payout on one order is a decision about money, not a tidying, and the refusal it
        // would replace costs a person one read of the other case.
        // Both types: a settled case the typed read cannot see is one this close would call unpaid.
        const settledElsewhere = await countOrderCasesWhere(tx, orderCase.orderId, (row) =>
          row.id !== input.caseId && stateOf(row.refundStatus) === "manual_settled",
        );
        if (settledElsewhere > 0) {
          refusal = { reason: "hand_payout_second_case", message: HAND_PAYOUT_SECOND_CASE_MESSAGE };
          return;
        }
      }
      closedWithoutPayout = paidByHand ? "hand_payout_recorded" : "provider_refund";
      if (providerPaidInFull && !paidByHand) {
        // The row still reads `manual_pending` because the webhook refused to clear a marker a
        // person owns. The money is back, so this close is the write that says so: the marker,
        // the reservation and the note go in the same write that closes the case, and
        // `refundStatus` moves to `refunded` so every reader that asks the column gets the truth.
        await tx.orders.updateMany({
          where: { id: orderCase.orderId, refundStatus: "manual_pending" },
          data: {
            refundStatus: "refunded",
            // The cap goes with its base, the way every other clear of this column does: a
            // base left behind prices a row that owes nothing, and the next cap written from it
            // would be measured from money that is already counted.
            refundOwedMinor: null,
            refundSettledBaseMinor: null,
            refundNote: null,
            refundNotifiedAt: null,
          },
        });
      }
      // One sentence for the reference and the event, because for a seller the
      // reference is stripped out of the case while the events are not: the note is
      // the only place they read what closed it. A settled case also leaves the open
      // list, so that note is what a person finds months later.
      const handPaidClosed =
        "a hand payout had already been recorded on this order, so the case was closed as settled without a second payout";
      const providerPaidClosed = "paid by the payment provider, not by hand";
      await tx.order_cases.update({
        where: { id: input.caseId },
        data: {
          refundStatus: "manual_settled",
          refundReference: paidByHand
            ? reference
              ? `not paid twice: ${handPaidClosed} (${reference})`
              : `not paid twice: ${handPaidClosed}`
            : reference
              ? `${providerPaidClosed} (${reference})`
              : providerPaidClosed,
          // Written, not left to the row's history: a case that reached a provider-paid or
          // already-paid close is not a close without a payout, and the seller's card reads
          // this column alone. Omission would make the claim "every other close writes null"
          // true only by lifecycle rather than by this write.
          refundCloseReason: null,
        },
      });
      await tx.case_events.create({
        data: {
          caseId: input.caseId,
          at: now,
          actorType: "admin",
          actorId: input.adminId,
          kind: "refund_settled",
          amountMinor,
          reasonCode: closedWithoutPayout,
          note: paidByHand
            ? `Not paid twice: ${handPaidClosed}.`
            : "The payment provider had already paid this refund, so the case was closed as settled without a hand payout.",
        },
      });
      return;
    }
    // A decision that refunded nothing reaches this transaction only because the order read as
    // refunded above, and the close arm above is the answer for it. If the row moved between that
    // read and this one, the close arm is skipped and execution would fall through to the payout
    // below with a zero amount: a `cod_settlement` row for nothing, and a case closed as paid by
    // hand. The mover is not hypothetical - `case-refund-reinstated.ts` writes `manual_pending` on
    // the chargeback-reinstated path - so the hoist above widens what may enter, and this refuses
    // what the transaction cannot pay.
    if (amountMinor <= 0) {
      refusal = { reason: "no_amount", message: "This decision refunded nothing." };
      return;
    }
    if (fresh?.refundUnattributedAt || paymentDrifted) {
      // A refund on this payment could not be placed on an order, so no figure on this
      // row describes what has already gone back: the marker carries none of it, and
      // refundedMinor holds this case's reservation. Pricing the decision here would pay
      // the buyer money the provider may already have returned, on the one route whose
      // whole purpose is to stop a second payout. It is refused on the mark alone -
      // one field, no arithmetic - because while an unattributed refund is outstanding
      // there is no figure on the row that answers "how much is still owed".
      //
      // The decision path refuses this same situation at its refund guard, and from this
      // change it says this sentence too: both routes read the one chooser above and pick by
      // the same fact, so they answer the same string for the same row rather than each
      // returning its own. What the chooser adds is the other half of the same rule: on an
      // order with no open case the sentence names the provider instead of a case the person
      // cannot open from here. The reason codes stay different on
      // purpose - the decision path's refusal is one return shared with four other
      // situations and a spec branches on its code - so what is aligned here is the copy,
      // which is the part a person reads.
      refusal = {
        reason: "order_refund_unattributed",
        message: orderRefundUnattributedMessage(fresh?.openCaseId),
      };
      return;
    }
    const reserved = Math.max(0, Math.round(Number(fresh?.refundedMinor ?? 0)));
    if (reserved < amountMinor) {
      // Nothing is held for this payout any more (released, or never recorded), so
      // paying it out would move money the order has no record of.
      refusal = { reason: "not_reserved", alreadyRefunded: reserved, remaining: reserved };
      return;
    }
    // What the provider has settled since this decision was made, priced by the one
    // function the panel reads too, so the figure a person is shown and the figure this
    // route records cannot drift apart (row 1300). The marker alone is the order's whole
    // history: a decision is capped at what the order had left (case-rules.ts:352-364),
    // so a 300.00 decision on an order that had already returned 200.00 owes 300.00, and
    // the same row with the 200.00 arriving afterwards owes 100.00. Which of the two it
    // is comes from the base the decision recorded, and on a row written before the base
    // existed from the order's last settle stamp against the case's decidedAt.
    // The decision may not be larger than the cap the order recorded for it. On a row where they
    // were written together this never fires; on one where they were not - a hand write, a row from
    // before the reduce route guarded this arm, a writer that lowered a cap - paying the decision
    // would record more as refunded than the order ever set aside, which is the divergence the
    // close's release cannot fix by itself. Refused rather than priced from the cap: pricing from
    // the cap pays less than the decision and records it as settled, a silent under-refund on a
    // promise somebody made to the buyer. The wording is the reduce route's own (reconciliation.ts,
    // the refundReducibleByOperator refusal) so that one situation reads one way whichever route a
    // person presses.
    const capMinor = Math.max(0, Math.round(Number(fresh?.refundOwedMinor ?? 0)));
    if (capMinor > 0 && capMinor < amountMinor) {
      refusal = {
        reason: "cap_below_decision",
        message: `This order set aside ${(capMinor / 100).toFixed(2)} EGP for this refund, and the case decided ${(amountMinor / 100).toFixed(2)} EGP, so paying it by hand would record more as refunded than the order ever set aside. A refund a case holds is priced from the case's own decision, so its figure is changed by reopening the case and deciding the smaller one. Nothing was written.`,
      };
      return;
    }
    const price = caseHandRefundPrice({
      status: fresh?.refundStatus,
      decisionMinor: amountMinor,
      settledMinor: fresh?.refundSettledMinor,
      settledBaseMinor: fresh?.refundSettledBaseMinor,
      settledAt: fresh?.refundSettledAt,
      decidedAt: orderCase.decidedAt,
    });
    if (price.kind === "unprovable") {
      // Money moved on this order after the case was decided and the row does not say
      // how much of it did. Paying the decision would send that money a second time, and
      // paying the marker-subtracted figure could send the wrong amount the other way.
      // Refusing leaves the row where a person can still settle it at the provider. The
      // sentence says that and does not offer a reopen: a reopen is refused while anything
      // has settled on the order (reopenRefusalOf), so naming it here would send a person
      // to a route that answers with a different refusal.
      refusal = {
        reason: "settled_after_decision_unpriced",
        message: `This order does not record what has already been returned on this case, and the payment provider has settled money on the order since the decision, so this row cannot say how much of the ${(amountMinor / 100).toFixed(2)} EGP it decided is still owed by hand. Nothing was written. Reopening will not clear this: a reopen is refused while anything has settled on the order, so the case stays decided and the row stays here for a person to settle at the payment provider.`,
      };
      return;
    }
    if (price.kind === "no_decision") {
      refusal = {
        reason: "no_decision",
        message: "This case has no decided amount to pay by hand, so nothing was written.",
      };
      return;
    }
    if (price.kind === "covered") {
      // The whole decision is already back with the buyer. Paying nothing and closing
      // would record a hand payout that did not happen and take the row out of the queue
      // on the way, so this refuses instead and leaves the case for a person.
      refusal = {
        reason: "settled_at_or_above_decision",
        message: `The payment provider has already returned ${(price.settledSinceDecisionMinor / 100).toFixed(2)} EGP to the buyer since this case was decided, which covers the whole ${(amountMinor / 100).toFixed(2)} EGP it decided. There is no hand payout to record: paying it would send the money twice. Nothing was written. Check the refund at the provider - if the money is back with the buyer, this case needs closing without a hand payout.`,
      };
      return;
    }
    // The helper has already refused the sizes at which this would be negative.
    const payoutMinor = price.kind === "owed" ? price.owedMinor : 0;
    // Row 1442. The ledger row's reference and the case's refundReference are the
    // only two things that tie this payout to the transfer that carried it, so a
    // settlement with no usable one is refused here - at the branch that records
    // money - and not on the closes above, which pay nobody and have no transfer to
    // name.
    //
    // Keyed on the money, not on the branch. That the closes above have all returned by
    // here, and that caseHandRefundPrice answers only "owed" with a positive owedMinor,
    // is an invariant of the code above this line rather than a condition stated here; a
    // fifth kind of price, or a close that starts falling through, would otherwise make
    // this rule refuse a row that pays nobody.
    if (payoutMinor > 0 && !reference) {
      refusal = { ...HAND_PAYOUT_REFERENCE_REQUIRED };
      return;
    }
    // What this payment handed over. Absent is the whole remainder - the behaviour every caller
    // had before the field existed - and anything present is read here rather than at the route,
    // so no caller can hand this function an amount it silently ignores.
    //
    // The bound is load-bearing rather than validation, and the reason is worth keeping beside
    // it: a payment retyped under a different reference is indistinguishable from a genuine
    // second instalment by any identifier - not the reference, not a sequence, not the amount -
    // so what bounds the damage is that no payment may take the row past the decision. Relaxing
    // it as redundant is how that bound would be lost.
    const requestedMinor =
      input.amountMinor === undefined || input.amountMinor === null
        ? payoutMinor
        : Number(input.amountMinor);
    if (requestedMinor !== payoutMinor) {
      const named = Number.isFinite(requestedMinor)
        ? `${(requestedMinor / 100).toFixed(2)} EGP`
        : String(input.amountMinor);
      // A remainder of zero is not this arm's shape: a decision the provider has already covered
      // is refused earlier, by the price arm that answers `covered`. What reaches here is a figure
      // this route cannot use.
      if (!Number.isInteger(requestedMinor) || requestedMinor <= 0) {
        // Not a silent zero and not a rounded figure: an amount this route cannot read is a
        // refusal that names what it refused and what it knows, because a caller whose field is
        // quietly ignored believes a payment was recorded that never was.
        refusal = {
          code: 400,
          reason: "amount_not_payable",
          message: `This payment of ${named} cannot be recorded: an amount has to be a whole number of piastres, more than zero. Nothing was written. This case still owes ${(payoutMinor / 100).toFixed(2)} EGP by hand.`,
        };
        return;
      }
      if (requestedMinor > payoutMinor) {
        refusal = {
          code: 400,
          reason: "amount_above_remainder",
          message: `This payment is ${named} and the case still owes ${(payoutMinor / 100).toFixed(2)} EGP. A hand payment may not exceed what the row still owes, so nothing was written. Enter an amount up to ${(payoutMinor / 100).toFixed(2)} EGP.`,
        };
        return;
      }
    }
    // A payment that covers the remainder is the close; one that does not leaves the case
    // where it is. `requestedMinor <= payoutMinor` is the whole of that arithmetic, so there is
    // no second coverage test to drift from it.
    const partial = requestedMinor < payoutMinor;
    // The subtraction below is only attributable when this case is the order's only one still
    // holding a reservation. `refundedMinor` is the order's running total: with a second case
    // holding money, "this decision less what the provider settled" comes off a figure that also
    // holds the other case's money, and that case's refund then disappears from the field its own
    // settle guards on. No formula can say which part of a pooled number belongs to this case, so
    // the state is refused to a person instead of guessed at, with the `reservation_not_attributable`
    // outcome the chargeback close above uses.
    //
    // The count asks about reservations, not about cases. An open undecided case has no reservation
    // on the order - `refundStatus` is null until a decision writes one - so on an order with one
    // reserved case and one merely open case every minor unit in `refundedMinor` belongs to the
    // first, the figure is fully attributable, and refusing it would be a guard whose sentence is
    // false about the row it refuses. It differs from the chargeback close's count on purpose: that
    // one releases a reservation, so a case that is merely open can take the order before the
    // release lands; this one subtracts from a figure, and the question is only whose money is in it.
    //
    // Narrow is safe because the race is closed elsewhere: the cleared write CASes on `refundedMinor`
    // and the settled marker through `sameNumberAsRead`, so a second case reserving between this read
    // and the write makes the write match nothing and the settle throws rather than writing over it.
    //
    // Reachable through the product, not only by hand: a decision leaves the order `manual_pending`
    // with its reservation pooled, the sweep releases the freeze because the case is decided, and a
    // second case opens - `orderOpenForACaseArms` refuses a refund status of "pending" and keeps
    // every other state open on purpose, so `manual_pending` is exactly the state it lets through.
    // A decision writes the order's status only where the money it recorded reached the total
    // (refundStatusPromotion, the same function the admin clear of an unattributed refund writes
    // through); a decision that returns part of the money writes the ledger and the settled marker
    // and leaves the column alone, because the seven RefundStatus states have no partial -
    // `partly_refunded` is a money state folded from the log, not a column value. This count is the
    // reader that has to hold for both: a reservation on another case is what makes the figure
    // unattributable, whether or not the order's own column ever learned about it.
    // Both types, reservation statuses only: a reservation on another case is what makes the
    // figure unattributable, whether or not the order's own column learned about it.
    const otherHolding = await countOrderCasesWhere(tx, orderCase.orderId, (row) =>
      row.id !== input.caseId && isRefundState(row.refundStatus, RESERVATION_HOLDING_REFUND_STATUSES),
    );
    if (Number(otherHolding) > 0) {
      refusal = {
        reason: "reservation_not_attributable",
        message:
          "This order has more than one case still holding its refund, so the amount it records as refunded cannot be attributed to this one. A case counts when it still has a refund reserved on it, whether it is open or decided. Nothing was written: settling against it could take another case's reservation with it. Settle or clear the other case's refund first, then settle this one.",
      };
      return;
    }
    const settledSinceDecisionMinor = Math.max(0, amountMinor - payoutMinor);
    // The amount on this row is what the payment handed over - the whole remainder unless a part
    // of it was given - because the row is the record of money that moved and not of the
    // obligation it was measured against. It stays outside the object so the `direction` this
    // file's own case scans for sits close to the call it belongs to.
    await tx.ledger_entries.create({
      data: {
        orderId: orderCase.orderId,
        caseId: input.caseId,
        account: "platform",
        entryType: "cod_settlement",
        amountMinor: requestedMinor,
        currency: "EGP",
        direction: LEDGER_DIRECTION.debit,
        // `|| null`, not the empty string: a row that pays nothing has no reference to
        // carry, and an empty string on a money row reads as a field somebody filled.
        reference: reference || null,
        // Built here rather than read from `settleRowKey`, which is nullable because the probe
        // above is also asked from the catch, where there may be no reference and so no row to
        // find. At this insert the reference is proven: a payout with no usable one was refused at
        // HAND_PAYOUT_REFERENCE_REQUIRED above it. Typing the key as the proof rather than casting
        // it is the point - `settleRowKey as string` would be the `any` one level down.
        idempotencyKey: `${key}-settled-${reference}`,
      },
    });
    // The money this payment moved, held out of the transaction so the buyer's notice below can
    // be sent once the payout has committed. Set for both arms: a part payment moves money too,
    // and the notice is the buyer's only word that it arrived.
    payoutRecordedMinor = requestedMinor;
    // The movement this payment is, for the two writers below that key their row on it: the
    // seller's reversal and the order's log. Computed above, outside the retry, because the
    // after-commit sync needs the same id.
    if (!partial) {
      await tx.order_cases.update({
        where: { id: input.caseId },
        // A hand payout is not a close without one, so the reason is written null rather than
        // left to whatever the row carried: the seller's card reads this column alone, and a
        // stale close reason over a settled case would explain money that was paid by hand.
        //
        // `handPayoutOverdueAt` goes with it. The sweep stamps that mark on a decided case whose
        // payout nobody recorded, and the reopen guard refuses while it stands - so a person who
        // does the first thing the refusal tells them (record the payout) has to leave the mark
        // answered, or the next reopen meets the same sentence and the only exit left is to
        // declare that no payout was recorded over money that was recorded. This write is the
        // fact the mark was waiting for, so it clears it in the same transaction.
        //
        // A part payment below deliberately does not: the case stays `manual_pending` with money
        // still owed, so the mark keeps asking until the decision is settled in full.
        data: {
          refundStatus: "manual_settled",
          refundReference: reference || null,
          refundCloseReason: null,
          handPayoutOverdueAt: null,
        },
      });
      // The order leaves the queue in the same transaction that records the
      // settlement: a row that cannot be cleared is a list nobody can finish.
      // The notice stamp is per entry into "manual_pending", not per order: the admins
      // are told about the hand refund this order is waiting on, and there is no longer
      // one waiting once this settle lands. Cleared by its own compare-and-set ahead of
      // the status write, because that write changes the value this one matches on, and
      // its count is what decides whether the status write may run at all: a clear that
      // matched nothing means the row was not the one this transaction read.
      const rearmed = await tx.orders.updateMany({
        where: { id: orderCase.orderId, refundStatus: "manual_pending" },
        data: { refundNotifiedAt: null },
      });
      if (rearmed.count !== 1) {
        throw new Error(
          `order ${orderCase.orderId} was not waiting on a hand refund when this settle ran, so nothing was written`,
        );
      }
    }
    // What the reservation added and the payout did not use. The provider settled that part inside
    // the decision's lifetime, so the settle pays the remainder and the committed figure has to come
    // down by the difference: `refundedMinor` counts money committed, the reservation committed the
    // whole decision, and only the payout moved here. Left as it was, the row counts the provider's
    // settlement twice - once as money that moved and once as money still reserved.
    //
    // The clamp is at the marker this same write leaves, and it is not optional: a marker-only row -
    // a provider settlement that reached `refundSettledMinor` without raising `refundedMinor`, the
    // shape orders.ts:2553-2582 writes - would otherwise be taken below money that actually moved.
    // The figure is computed with the same rule `settledMarkerFor` applies below, so the two cannot
    // disagree about the row this write leaves.
    //
    // It is a clamp in both directions, and that has to be said plainly: where the marker already
    // stands above the reservation, the max sets the committed figure *up* to the marker this write
    // leaves, so this is not a write that can only lower the field. A raise on `refundedMinor` is a
    // raise on the figure every revenue reader in the tree prices from, so a reader deciding
    // whether this write is safe should read it as "the committed figure becomes the money that has
    // moved", not as "the committed figure comes down".
    //
    // Why the subtraction cannot exceed what this decision added: the guard above refuses
    // `not_reserved` when `reserved < amountMinor` (:841-846), and the two paths that lower a
    // reservation never reach this write - the chargeback arm above returns at :715 with the case
    // settled, and a reopen's release leaves the case open, so the rearmed compare-and-set at
    // :941-946 throws before this line. So `reserved >= amountMinor` here, and the clamp only has
    // the marker-only shape to protect.
    //
    // What that proves is a comparison, not an attribution: it says the figure being subtracted
    // from is at least as large as this case's decision, not that the figure is this case's
    // reservation. Those are different conditions, and the count above is what closes the second
    // one - a pooled figure can satisfy `reserved >= amountMinor` on every case that holds it.
    const markerBefore = fresh?.refundSettledMinor;
    const markerAfterMinor =
      markerBefore === null || markerBefore === undefined
        ? requestedMinor
        : Math.max(0, Math.round(Number(markerBefore))) + requestedMinor;
    const committedAfterMinor = Math.max(reserved - settledSinceDecisionMinor, markerAfterMinor);

    if (partial) {
      // A part payment leaves the case where it is: the decision is not covered, so nothing
      // closes. Three things the close below does are deliberately absent here, and each of them
      // would be a lie on this row - the owed figure, its base and the note stay, because the
      // remainder still owes them; the case stays `manual_pending` rather than `manual_settled`,
      // because a person still has money to send; and the reservation stands, because the rest of
      // the decision is still held on the order. No new column and no new state: the seven
      // refund statuses have no partial on purpose, and the money that moved is the marker.
      //
      // The same compare-and-set as the close, on the same two figures: a row whose committed
      // figure or marker moved since the read is not the row this payment was measured against,
      // and a second part payment racing this one has to re-read rather than write over it.
      const advanced = await tx.orders.updateMany({
        where: {
          id: orderCase.orderId,
          refundStatus: "manual_pending",
          ...sameNumberAsRead("refundedMinor", fresh?.refundedMinor),
          ...sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor),
        },
        data: {
          ...settledMarkerFor({
            currentMarker: fresh?.refundSettledMinor,
            statusBefore: "manual_pending",
            amountMovedMinor: requestedMinor,
            committedTotalAfterMinor: reserved,
            now,
          }).data,
        },
      });
      if (advanced.count !== 1) {
        throw new Error(
          "the order this cash refund belongs to is no longer in the state the case recorded, so nothing was settled",
        );
      }
    } else {
    const cleared = await tx.orders.updateMany({
      where: {
        id: orderCase.orderId,
        refundStatus: "manual_pending",
        // The figures this subtraction was computed from, so two settles cannot race one
        // correction: a row whose committed figure or marker moved since the read is not the row
        // this priced.
        ...sameNumberAsRead("refundedMinor", fresh?.refundedMinor),
        ...sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor),
      },
      data: {
        refundStatus: "refunded",
        // The payout the ledger row above records is money that moved, and
        // `refundSettledMinor` is the only column that says so: the settle used to leave
        // it at zero and leave `refundSettledAt` empty, so an order the platform had paid
        // cash out on claimed nothing had come back and carried no stamp of when it did
        // (row 1287). Nothing read it wrongly today - every money reader asks the status
        // first, and a refunded row answers from `refundedMinor` - but four writers price
        // a base from this marker (case-decision.ts:1715, order-cancel.ts:142,
        // settle-pending-refund.ts:367, orders.ts:1872) and are safe only because each of
        // them refuses a refunded order first. This is a record gap the revenue rule masks,
        // not a live revenue error, and it is closed here rather than left to the order of
        // two checks in somebody else's code.
        //
        // The marker is raised by what moved, never assigned to the decision's figure: a
        // provider refund that paid part of this decision already raised it, and the
        // payout here is the remainder. Same write, same transaction, and the one helper
        // that writes these two columns (order-refund-record.ts:64).
        ...settledMarkerFor({
          currentMarker: fresh?.refundSettledMinor,
          statusBefore: "manual_pending",
          amountMovedMinor: payoutMinor,
          committedTotalAfterMinor: reserved,
          now,
        }).data,
        // The reservation less the part the provider already settled, floored at the marker this
        // write leaves. See the block above the update for why the floor and why the subtraction
        // cannot exceed what the reservation added.
        refundedMinor: committedAfterMinor,
        refundOwedMinor: null,
        refundSettledBaseMinor: null,
        refundNote: null,
        // Which rail moved this money, and nothing about the figure. A person paid it out, so no
        // provider was asked to return the platform's commission; the commission is given back on
        // a refund either way, and the money readers price it from the kept share without reading
        // this stamp. What it buys is the sentence: a commission that came back on a refunded
        // order otherwise cannot be told apart from one nobody recorded.
        platformFeeKeptAt: now,
      },
    });
    if (cleared.count !== 1) {
      // The case and its order were read above and a missing one answers 404, so a
      // zero match here means the row moved or was deleted out of band - manual DB
      // work, a migration, a restore - between that read and this write. Throwing
      // is what keeps the ledger row, the case status and the case event from being
      // written around an order that is not there: a hand payout recorded with no
      // order carrying it is money out of the books, and the rest of this
      // transaction describes a settlement that did not happen.
      throw new Error(
        "the order this cash refund belongs to is no longer in the state the case recorded, so nothing was settled",
      );
    }
    }
    // The seller's reversal, in this transaction: the reservation hold stops at this commit
    // and the debit that replaces it lands at the same one. Outside it, the shop reads the
    // seller's share as available for as long as the writer takes - and forever if the
    // writer never runs, because a settled order transitions again for nobody.
    await syncSellerLedgerInTransaction(orderCase.orderId, tx, {
      // The movement, not the kind of movement: the remainder paid after a part payment is a
      // different refund, and one event id for two movements drops the second debit as a repeat.
      refundEventId: settleEventId,
      // The order's status stays `manual_pending` on a part payment, so the writer has to be told
      // that money moved by the marker this write leaves. Without it the settled view is the raw
      // row, and the seller keeps a share of money that has gone back to the buyer. On the close
      // the status is already `refunded` and this flag is not read.
      refundSettledFromMarker: true,
    });
    await tx.case_events.create({
      data: {
        caseId: input.caseId,
        at: now,
        actorType: "admin",
        actorId: input.adminId,
        kind: "refund_settled",
        amountMinor: requestedMinor,
        // The decision's own figure is not the money that moved when the provider paid
        // part of it, and the case's events are what a person reads months later:
        // without this sentence the row says 100.00 against a 300.00 decision and
        // nothing on it explains the difference.
        //
        // A part payment says what it left behind, because the case is still on the queue and the
        // next person to open it needs the remainder from the record rather than from arithmetic
        // they have to reconstruct.
        note: partial
          ? `${reference ? `reference ${reference}. ` : ""}${(
              requestedMinor / 100
            ).toFixed(2)} EGP of this ${(amountMinor / 100).toFixed(2)} EGP decision was paid by hand, so ${(
              (payoutMinor - requestedMinor) / 100
            ).toFixed(2)} EGP of it is still owed.`
          : payoutMinor < amountMinor
            ? `${reference ? `reference ${reference}. ` : ""}The payment provider returned ${(
                settledSinceDecisionMinor / 100
              ).toFixed(2)} EGP of this ${(amountMinor / 100).toFixed(2)} EGP decision after it was made, so ${(
                payoutMinor / 100
              ).toFixed(2)} EGP was paid by hand.`
            : reference
              ? `reference ${reference}`
              : null,
      },
    });
    // The refund is a fact in the order's log, not only on the case's own timeline (row 2657). Every
    // reader that folds the order - the buyer's page, anything reconciling from the events - reads
    // money that moved from a `refund_settled` event, and this write appended one to `case_events`
    // only. So the order's log said nothing had come back while its columns said the payout had, and
    // the buyer's page printed "we have not been able to confirm this refund yet" over money a person
    // had already sent.
    //
    // The shape is the provider path's, field for field (case-decision.ts:2434): the same kind, the
    // amount that actually moved, `full` read off the settled marker this write leaves rather than
    // assumed from the decision's figure, the case id, and a null `refundKey` because no provider
    // refund carries this money. The discriminator is the settle's own - the same string the seller
    // ledger above uses for this payout - so it cannot collide with the decision's event, which is
    // keyed `case-decision:<case>[:<generation>]`, and a retry of this settle appends nothing twice.
    //
    // `full` is read off the settled marker this write leaves, against the order's total, rather than
    // derived from the log this event joins. The two can disagree - an earlier settlement on this order
    // that never wrote an event leaves the log summing to less than the columns - and the disagreement
    // is one-sided on purpose: a buyer whose money fully went back must not read "partly refunded"
    // because an older writer was silent. The event says what the platform actually settled; the log's
    // short sum is the incomplete side, and the webhook and sweep sites of row 1985 are what close it
    // one writer at a time. Where they disagree, the fold catches up to the row, not the other way.
    //
    // The retry is refused before it reaches here by the rearmed compare-and-set above, which throws
    // when the order is not waiting on a hand refund; that is what makes the second call a no-op
    // rather than a second settlement, and it is pinned by a case that settles twice.
    // The part of the reservation the provider had already settled comes off here, and the order's
    // log has to say so before the settle below says what moved: the column and the fold's
    // committed figure are two accounts of one number, and this write is the one that lowers it
    // without any other event carrying the drop. The movement is signed because the clamp can also
    // raise the figure to the marker, and the writer picks the kind from the direction.
    await recordRefundMovementIn({
      tx,
      orderId: orderCase.orderId,
      movementMinor: committedAfterMinor - reserved,
      discriminator: `${caseDecisionRefundEventId(input.caseId, generation)}:released:settled`,
      actorType: "admin",
      actorId: input.adminId ?? null,
    });
    const settledInOrderLog = await recordOrderEventIn(
      tx,
      {
        orderId: orderCase.orderId,
        kind: "refund_settled",
        actorType: "admin",
        actorId: input.adminId ?? null,
        discriminator: settleEventId,
        at: now,
        data: {
          amountMinor: requestedMinor,
          // A part payment never makes the order fully refunded, whatever the marker says: the
          // decision is not covered and the case is still on the queue.
          full:
            !partial &&
            orderTotalMinorOf(order.total) > 0 &&
            markerAfterMinor >= orderTotalMinorOf(order.total),
          caseId: input.caseId,
          refundKey: null,
        },
      },
      {
        // The columns and the ledger row are this write's own, above, in this transaction, and this is
        // the claim that says so: the row this event joins must still carry the status and the committed
        // figure this settle just set, so a row some other writer moved is not described by this event.
        // The writer also answers zero for a key its log already holds, which is the second way this
        // claim misses and the one a retried settle would meet if it ever reached here.
        //
        // The `"refunded"` here is coupled to the status the write above sets, on purpose: change one
        // and this claim matches nothing, which refuses every payout at the append instead of at the
        // write that moved the status. A change to that literal is a change to this line.
        where: {
          id: orderCase.orderId,
          // The status and the figure this payment's own write left. A part payment leaves the
          // row `manual_pending` with its committed figure untouched, so claiming `refunded`
          // there would match nothing and refuse every part payment at the append.
          refundStatus: partial ? "manual_pending" : "refunded",
          refundedMinor: partial ? reserved : committedAfterMinor,
        },
        data: {},
      },
    );
    if (settledInOrderLog.count !== 1) {
      // A claim that matched nothing would commit the payout with no event in the order's log, which
      // is the defect this append closes; throwing keeps the money and its record in one transaction.
      // Two shapes reach here - the row no longer carries what this write set, or the log already holds
      // this settle's key - and both are refusals rather than no-ops, because the columns, the ledger
      // row and the case event above have already moved by the time this line runs.
      throw new Error(
        "the order this hand payout belongs to could not take its refund event, so nothing was settled",
      );
    }
    });
  } catch (error: any) {
    if (isDuplicateKey(error)) return alreadySettled;
    if (isWriteConflict(error)) {
      // The other settle got there first. If its row is there, the money is
      // settled and this admin is told so in one plain sentence; if it is not,
      // this one lost to something else and gets one more try.
      if (await settledAlready()) return alreadySettled;
      if (attempt < 2) continue;
      return {
        ok: false,
        code: 409,
        reason: "settle_not_recorded",
        message: "This settlement could not be recorded because the order kept changing. Nothing more was written; reload and try again.",
      };
    }
    // Never the driver's message: it carries a file path and a code excerpt, and
    // this response is read by an admin.
    throw error;
  }
  break;
  }
  if (refusal) {
    // A refusal that wrote its own sentence keeps it. The shared formatter has no
    // arm for the dispute, so it falls back to "this order already has 0.00 EGP
    // recorded as refunded" - which names a remainder and hides the bank's reversal,
    // the cause, behind it.
    const message =
      refusal.message ??
      (refusal.reason === "not_reserved"
        ? "This order no longer holds a reservation for this cash refund, so paying it out would move money the order has no record of. Check the case before settling."
        : refundedMinorRefusal(refusal));
    return { ok: false, code: refusal.code ?? 409, reason: refusal.reason, message };
  }
  // The seller's side of a refund settled by hand. A cash order earns at the
  // courier's remittance, so an order that earned, was decided through a case and
  // then settled here keeps its earning unless the wallet is told: the platform's
  // debit is written above, and this is the row that takes the same money out of
  // the seller's balance. Keyed on this decision, so a repeat of it settles instead
  // of writing a second reversal, and a second settlement on the same order writes
  // its own row instead of being mistaken for this one.
  await syncSellerLedgerQuietly(orderCase.orderId, logger, {
    refundEventId: settleEventId,
    refundSettledFromMarker: true,
  });
  // The buyer hears that the money arrived, in the same call that recorded it and after that
  // transaction committed. Until this line the only buyer notice on this route was the decision's,
  // which fires before any money moves: a buyer was told a decision had been made and never told
  // the payout happened. Deliberately not a job - a notice dispatched separately is a notice that
  // can be lost while the write stands - and it runs only where a payout was recorded, so the
  // closes that pay nobody (a chargeback, a provider refund, an order already paid) tell the buyer
  // nothing new, because nothing new happened to their money.
  if (payoutRecordedMinor > 0) {
    await notifyBuyerHandPayoutRecorded({
      db: prisma,
      orderId: orderCase.orderId,
      userId: order.userId,
      amountMinor: payoutRecordedMinor,
      // The stamp the notice writes: the buyer was told, and when.
      now: new Date(),
    });
  }
  return { ok: true, ...(closedWithoutPayout ? { closedWithoutPayout } : {}) };
};

/**
 * Completes the order a keep-the-money decision leaves standing (row 729).
 *
 * The decision's own write clears the order's mark and nothing else, so an order
 * whose completion was refused while the case held the money stays in
 * pending_payment with no case, no sweep and no queue holding it: the buyer's
 * order never resolves and the seller is never paid, and nothing reports it
 * because every part believes another one owns it. A claim that failed means the
 * sale stands, so the order completes.
 *
 * It runs after the decision's own transaction, because completeOrders takes its
 * own: the claim it writes is what stops a second completion, and a transaction
 * nested inside this one could not see it. Every way it can refuse leaves the
 * order exactly where it was and is recorded on the case, because an order with
 * the money kept and nothing fulfilled is a state a person has to be able to
 * find. It is never flattened into a cancellation, which would say no sale
 * happened while the money stayed.
 */
export const completeTheOrderTheCaseKept = async (input: {
  orderId: string;
  caseId: string;
  now: Date;
}): Promise<void> => {
  // `readStatus` is the status this attempt read the order in. The stamp below compares
  // against it, so an order that moved between the read and the stamp is left alone rather
  // than stamped on the strength of a stale read.
  const record = async (why: string, readStatus?: string | null) => {
    logger.error(
      `Case ${input.caseId} kept the money on order ${input.orderId}, but the order did not complete: ${why}. It is left as it was, so a person can complete or cancel it deliberately.`,
    );
    try {
      await prisma.case_events.create({
        data: {
          caseId: input.caseId,
          at: input.now,
          actorType: "system",
          actorId: null,
          kind: "completion_refused",
          note: `The decision kept the money, so the sale stands and this order should have completed. It did not: ${why}. The order is left as it was.`,
        },
      });
    } catch (error) {
      // The decision is already committed. A note that cannot be written must not
      // turn a recorded decision into an error someone would retry.
      logger.error(
        `Case ${input.caseId}: could not record why order ${input.orderId} did not complete: ${error}`,
      );
    }

    // The order is stamped for a person in the same swallow as the note above, and for the
    // same reason: the decision is already committed, so a stamp that fails must not turn it
    // into an error someone would retry. Two things it does not do. It does not touch
    // status, because the order has to stay where the sweeps and the queue can see it as it
    // was read. And it does not overwrite a stamp that is already there: the compare-and-set
    // only matches an order with no stamp, so the first writer's reason is the one a person
    // reads, and a second refusal on the same order cannot replace it.
    //
    // Only the statuses the clear action completes from are stamped - the same list, not a
    // second literal - so a stamp cannot land on a status the queue would offer an action
    // the clearer then refuses.
    if (readStatus && stampedOrderStatuses().includes(readStatus)) {
      try {
        const stamped = await prisma.orders.updateMany({
          where: {
            id: input.orderId,
            status: readStatus,
            AND: [unset("needsReconciliationAt")],
          },
          data: {
            needsReconciliationAt: input.now,
            reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON,
            reconciliationKind: "completion_refused",
          },
        });
        if (stamped.count !== 1) {
          // Not an error: the order moved out of the status this attempt read, or another
          // writer stamped it first. Both leave it where a person can find it, and the case
          // event above already records why this attempt did not complete.
          logger.error(
            `Case ${input.caseId}: order ${input.orderId} was not stamped for reconciliation: it left ${readStatus}, or already carries a stamp.`,
          );
        }
      } catch (error) {
        logger.error(
          `Case ${input.caseId}: could not stamp order ${input.orderId} for reconciliation: ${error}`,
        );
      }
    }
  };

  // The status the order was read in, kept outside the try so the catch arm can stamp the
  // order as well: an exception out of completeOrders leaves the order exactly as it was,
  // with the money kept, which is the state this stamp exists to hand to a person.
  let readStatus: string | null = null;

  try {
    // Read fresh, with the lines completion works from: the order was read at the
    // top of this decision, before the money moved, and its lines are what the
    // claim takes stock against.
    const fresh = await prisma.orders.findUnique({
      where: { id: input.orderId },
      include: { items: true },
    });
    if (!fresh) return record("the order no longer exists");
    // From here the order exists, and this is the status the stamp compares against.
    readStatus = fresh.status;
    // Another path completed it. That is the outcome this wanted.
    if (fresh.status === "Paid") return;
    if (fresh.status !== "pending_payment") {
      return record(
        `the order is ${fresh.status}, so it is not waiting for a completion`,
        fresh.status,
      );
    }
    // What this proves is that no payment was ever attempted for this order, and
    // that is all it proves: paymentIntentId is written when the intent is
    // created, so a null one means no intent exists - not that a payment failed.
    // An intent that was created and then declined, or left in requires_action by
    // an abandoned 3DS challenge, still carries its id here and is not this case.
    // The shape this refuses is the one a broken checkout leaves: a card order is
    // created in pending_payment and has its intent stamped in the same request,
    // so a pending_payment order with no intent is a checkout that broke between
    // those two writes, and completing it wrote Paid with no payment reference
    // and paid the seller for a payment nobody ever started.
    // Cash on delivery is not a carve-out here and does not need one: those
    // orders are created Pending, and the status check above refuses them before
    // this line.
    if (!fresh.paymentIntentId) {
      return record(
        "the order records no payment: it carries no payment intent, so nothing was ever charged for it",
        fresh.status,
      );
    }
    // An intent that exists is not a payment that landed. The check above refuses an order
    // with no intent at all; this asks the provider what became of the one it has, because a
    // declined card and an abandoned 3-D Secure challenge both keep their id and both reach
    // here. Completing on either writes Paid and pays the seller for money nobody took.
    const capture = await captureStateAtProvider({
      id: fresh.id,
      paymentMethod: fresh.paymentMethod ?? null,
      paymentIntentId: fresh.paymentIntentId ?? null,
    });
    // A switch rather than a chain of ifs, and exhaustive on purpose. What follows this block
    // completes the order - writes Paid and pays the seller - so the states that may reach it are
    // two named ones and nothing else. The chain refused four values and let everything else
    // through, which is right for exactly one of the five and is the most dangerous direction in
    // this file: a sixth state would have fallen into a completion nobody decided it could have.
    switch (capture) {
      case "not-supported":
        // A rail this check has no implementation for. Refusing is the conservative direction
        // and it is deliberate: an admin reads the rail's name here and knows the completion is
        // blocked on a missing check rather than on anything the provider said.
        return record(
          "the capture check is not implemented for this order's payment rail (Paymob), so whether the money was taken cannot be asked, and a sale is not recorded without an answer",
          fresh.status,
        );
      case "unknown":
        return record(
          "the provider could not be read, so whether this order's money was taken is unknown, and a sale is not recorded on a guess",
          fresh.status,
        );
      case "no-intent":
        // Not the sentence below it: that one says the provider did not report its intent as
        // succeeded, and an order with no intent was never asked (row 1301). A money decision on a
        // false premise about the read it rests on is the thing this arm exists to stop.
        return record(
          "the order carries no payment intent, so no provider was asked whether its money was taken and there is no sale to stand",
          fresh.status,
        );
      case "not-captured":
        return record(
          "the order's payment was never taken: the provider does not report its intent as succeeded, so there is no sale to stand",
          fresh.status,
        );
      // The two a completion may act on. `captured` is the money; `not-applicable` is an order no
      // provider holds, so there is nothing to ask about.
      case "captured":
      case "not-applicable":
        break;
      default: {
        // Not a refusal with a sentence: a state this file does not know is a decision somebody
        // has to make, and the compiler is where it is made. Writing it here is what keeps the
        // completion below reachable from two states rather than from everything.
        const unhandled: never = capture;
        throw new Error(`unhandled capture state in a case decision: ${String(unhandled)}`);
      }
    }
    if (!fresh.userId) {
      return record(
        "the order has no buyer recorded, so completion has nothing to file the cart and the coupon against",
        fresh.status,
      );
    }
    const buyer = await prisma.users.findUnique({
      where: { id: fresh.userId },
      select: { id: true, name: true, email: true },
    });
    if (!buyer) return record("the buyer's account is gone", fresh.status);
    // Loaded here rather than at the top of the file, because shared.ts builds a
    // Stripe client as it loads and the case sweep imports this module with no
    // provider key. reconciliation-queue.ts requires it lazily for the same
    // reason.
    const { completeOrders } = require("../controllers/order/shared");
    const completed = await completeOrders(
      [fresh],
      buyer,
      {
        status: "Paid",
        ...(fresh.paymentIntentId ? { paymentIntentId: fresh.paymentIntentId } : {}),
        // Only what the order recorded. A default here would write "card" onto a row whose
        // rail nobody knows, which is the answer this path is least entitled to guess.
        ...(fresh.paymentMethod ? { paymentMethod: fresh.paymentMethod } : {}),
      },
    );
    if (completed.length === 1) return;
    // The claim matched nothing, so the order moved between the read above and
    // the claim. A Paid order is the outcome this wanted; anything else, including
    // the reconciliation stamp that only an admin may clear, is a refusal to
    // record.
    const after = await prisma.orders.findUnique({
      where: { id: input.orderId },
      select: { status: true, needsReconciliationAt: true },
    });
    if (after?.status === "Paid") return;
    return record(
      after?.needsReconciliationAt
        ? "the order is stamped for reconciliation, and only an admin clearing that stamp may complete it"
        : `the order is ${after?.status ?? "gone"}, so the completion claimed nothing`,
      // A gone order has nothing to stamp, and the stamp write refuses a status it does
      // not recognise, so passing what was read is safe whichever way this went.
      after?.status ?? null,
    );
  } catch (error: any) {
    return record(`completion refused: ${String(error?.message ?? error)}`, readStatus);
  }
};

/**
 * Take the claim for one decision round, treating a marker from a round this case has left as spent
 * rather than as a decision in progress.
 *
 * The claim itself is one `SET NX`, and it is what makes exactly one caller the winner. What it cannot
 * tell on its own is a marker from an ended round from one written by this round: both are the same
 * key, so both refuse. That is the defect this exists for - a reopen that lands inside a decision's
 * post-commit tail leaves that tail's marker behind, and the next decision on the new round would then
 * be refused for a day by a marker naming a round nobody is in.
 *
 * So: try the claim; if the key holds a marker naming an EARLIER round, delete exactly that value and
 * try once more; if it holds this round's marker, a later one, or anything that is not a marker at all
 * (a live lease token, a value this code did not write), refuse. The second claim is still the only
 * thing that hands out the key, so two callers racing here cannot both win - one loses the `SET NX` as
 * it always would.
 */
const claimDecisionRound = async (caseId: string, round: number): Promise<Lease | null> => {
  const key = claimKey(caseId);
  const first = await claimLease(key, CLAIM_TTL_SECONDS * 1000);
  if (first) return first;

  const held = await redis.get(key);
  const heldRound = generationOfMarker(held);
  // Nothing held: another caller took and released between our SET NX and this read, so the answer is
  // still "not ours" rather than a second attempt on a guess. Unreadable values keep the refusal too.
  if (held === null || heldRound === null || heldRound >= round) return null;

  await redis.eval(CLEAR_ONE_MARKER, 1, key, held);
  return claimLease(key, CLAIM_TTL_SECONDS * 1000);
};

/**
 * Close a duplicate open case, beside the decision path because that is the only other way a case
 * ends.
 *
 * A decision is not what happened here: nothing was reviewed, no outcome was written, the buyer is
 * not told their case was decided, and the order is not completed - the case that is kept still
 * holds it. So this is its own writer, and it writes the status, `closeReason: "duplicate"`, and
 * one `case_events` row naming the kept case. The implementation lives in
 * `scripts/lib/open-case-duplicate-close.js` because the deploy script that creates the
 * one-open-case index has to call the same writer without a TypeScript build, the same shape as
 * `scripts/lib/index-definition.js` being read by both a script and the boot check.
 *
 * Its exit is the buyer's case page: a closed row with no outcome and the duplicate reason says so
 * and points at the contact page an admin reads to reopen it. Any other closed row with no
 * outcome says only that it is closed.
 */
export { closeDuplicateCase, closeDuplicatesOnOrder } from "../../../../scripts/lib/open-case-duplicate-close.js";
export const decideCase = async (input: DecideInput): Promise<DecideResult> => {
  const now = input.now ?? new Date();
  const actorType = input.actorType ?? "admin";

  const existing = await prisma.order_cases.findUnique({ where: { id: input.caseId } });
  if (!existing) return { ok: false, code: 404, reason: "not_found", message: "That case does not exist." };
  // A decided case answers with what was decided. This is what makes a double
  // submit, or a retry after a timeout, harmless.
  if (existing.decidedAt) {
    return {
      ok: true,
      alreadyDecided: true,
      amountMinor: existing.decisionAmountMinor ?? 0,
      refundStatus: existing.refundStatus ?? "none",
    };
  }
  if (!canTransition(existing.status, "decided")) {
    return {
      ok: false,
      code: 409,
      reason: "bad_status",
      message: `A case that is ${existing.status} cannot be decided.`,
    };
  }

  // One claim per case. A caller that cannot take it is told a decision is
  // already under way rather than being allowed to start a second one. Fail
  // closed: if Redis cannot answer, the decision does not start. The claim
  // releases only while it is still ours, so a decision that outlived its TTL
  // cannot clear the claim a later caller took.
  // The round this decision is written under: 0 for a case's first decision, the reopen instant in
  // milliseconds after one. It is the same number the refund keys and the event ids carry, so "which
  // round" has one definition rather than two.
  const round = caseGeneration(existing.reopenedAt);
  const claim = await claimDecisionRound(input.caseId, round);
  if (!claim) {
    return {
      ok: false,
      code: 409,
      reason: "decision_in_progress",
      message: "A decision for this case is already being processed. Wait for it to finish.",
    };
  }

  const release = claim.release;

  const order = await prisma.orders.findUnique({ where: { id: existing.orderId } });
  if (!order) {
    await release();
    return { ok: false, code: 404, reason: "order_missing", message: "The order this case is about no longer exists." };
  }

  const alreadyRefunded = Math.max(0, Math.round(order.refundedMinor ?? 0));
  const orderTotalMinor = toMinor(order.total ?? 0);
  // What this row has promised and not sent, read from the column.
  //
  // `refundedMinor` is money committed: a decision's reservation lands there, and so does every
  // refund that moved. A row can also carry a cap that the committed column never counted, and
  // then the money is owed outside `refundedMinor`. Two doors write that shape today, and both are
  // in this cut's own file: the unattributable arm, which records the cap and leaves the status
  // null because nothing in the row may tell a person to send, and the provider-unreadable-
  // permanent arm (`orders.ts`, `refundStatus: "manual"`), which records the same cap and the same
  // refusal stamp. Neither moves `refundedMinor`, so a decision on either row sees the whole
  // remaining order as capacity and commits money the row already owes.
  //
  // One status is inside the committed column and out of the subtraction: `manual_pending`, where the
  // decision increments `refundedMinor` and writes the cap in one pass, so subtracting the cap there
  // would count it twice and refuse a legitimate decision. It is excluded by name rather than by a
  // rule that cannot tell the shapes apart. `unverified` is excluded for a different reason and it is
  // a named limit of this cut: the provider's answer is unknown there, so what capacity means is a
  // decision of its own rather than an extension of this subtraction.
  //
  // `pending` is NOT one of those, and the column does not cover it. The cancel door's claim
  // (`order-cancel.ts:462-496`) writes the status, the cap, its source and the settled base and
  // leaves `refundedMinor` alone, so a pending row carries its cap outside the committed column
  // exactly as the two arms above do - `refundCapThisCancelQueues` prices that cap off the row's
  // committed figure as its basis, and at the claim that figure is whatever the row already carried.
  // It is out of the subtraction because no refunding decision can move money on a pending row at
  // all: the blocked guard below refuses one ("A refund on this order is already being processed."),
  // so the capacity cannot change the outcome however it reads. That guard runs after this check,
  // which is why the exclusion is written down rather than left to the guard: counting the cap here
  // would swap that sentence for this check's "owes ... nobody has sent yet", which names a hand
  // payment on a row the cancel door has already queued for the lifecycle job.
  //
  // Read from the column and not from the fold: the log is a lifetime total of what happened to the
  // money, the column is the current figure, and a reader that needs a current obligation takes the
  // column (todo-01MA3WQ01HSKJARSNHSD59VYZA). `refundOwedReading` is the reading the surfaces
  // already use for it, so this is the same figure a person sees rather than a second one.
  // `failed` is not in this list, and it is out because no door writes it on an order rather than
  // because its arithmetic is unknown. The refund-status census enumerates 33 writes to
  // `orders.refundStatus` - `null`, `refunded`, `pending`, `manual`, `manual_pending`, `disputed` and
  // `unverified`, plus five that compute a value rather than write one, and none of the 33 produces
  // `failed`. The one writer of that value is this function's own failure path below
  // (`refundStatus = "failed"`, then `recordedStatus`), and its persistence is the case row:
  // `tx.order_cases.update` in that path's transaction, keyed on `input.caseId`, with
  // `refundStatus: recordedStatus`. The only order write on that path is the `notSent` arm's
  // `tx.orders.updateMany`, which writes `manual` with the cap, the source and the base - the shape
  // this list already covers. So a failed row carrying a cap cannot be produced here, and
  // a status nobody writes needs no measurement; one added to this list without it is the shape
  // this cut is fixing, one arm along.
  // `manual` is in this list, and it is not one shape: two doors write that exact status with a cap.
  //
  // The provider-refused arm (`orders.ts`, the provider-unreadable-permanent answer) writes `manual`
  // and the cap and leaves `refundedMinor` where it was, so the cap is money the committed column
  // never counted and the capacity has to count it. That entry is held by a case rather than by this
  // comment: with `manual` out of the list the guard below still refuses a refunding decision on that
  // row, so no money moves either way, but the person reads "A person is already settling a refund"
  // instead of the figure the row owes, and the case asserts the sentence rather than the outcome.
  //
  // The sweep's hand-off (`settle-pending-refund.ts:975-1010`) writes `manual`, raises
  // `refundedMinor` to the committed figure and records the cap beside it. There the two figures are
  // the same remainder seen twice - committed figure and cap, never two debts - so subtracting the
  // cap as well would count a figure already inside the column. It is inert here for one reason and
  // it is worth naming: the capacity clamps at zero, and zero is the right answer on a row the sweep
  // parked for a person to pay - the whole order is already committed to a refund nobody has sent.
  // The subtraction is right on that shape by clamping, not by construction, which is why the
  // hand-off shape has its own case asserting the outcome rather than a figure.
  const CAP_OUTSIDE_COMMITTED_STATES: readonly (string | null)[] = [null, "manual"];
  const promisedOutsideCommittedMinor = (() => {
    const status = String(order.refundStatus ?? "").trim();
    if (!CAP_OUTSIDE_COMMITTED_STATES.includes(status === "" ? null : status)) return 0;
    const reading = refundOwedReading(order);
    return reading.kind === "priced" ? reading.owedMinor : 0;
  })();
  const capacityMinor = Math.max(0, orderTotalMinor - alreadyRefunded - promisedOutsideCommittedMinor);
  const check = validateDecision({
    outcome: input.outcome,
    amountMinor: input.amountMinor ?? null,
    orderTotalMinor,
    alreadyRefundedMinor: alreadyRefunded + promisedOutsideCommittedMinor,
  });
  if (!check.ok) {
    await release();
    const message =
      check.reason === "nothing_left"
        ? promisedOutsideCommittedMinor > 0
          ? `This order owes ${(promisedOutsideCommittedMinor / 100).toFixed(2)} EGP that nobody has sent yet, so there is nothing left to refund on it. The figure is the refund a person still has to pay, not money that has gone back: read the payment provider before deciding.`
          : "This order has already been refunded in full, so there is nothing left to refund."
        : check.reason === "amount_above_total"
          ? `This order has ${(capacityMinor / 100).toFixed(2)} EGP left to refund, so a partial refund cannot be more than that.`
          : check.reason === "amount_not_positive"
            ? "A partial refund needs an amount above zero, in piastres."
            : "That is not an outcome a case can have.";
    return { ok: false, code: 400, reason: check.reason, message };
  }

  // The money has to still be there to give back. The order's own refund state
  // is the record of what happened to it outside this case, and a refunding
  // decision on an order that is already refunded, being refunded, in manual
  // hands, or under a bank dispute would pay the buyer twice or pay them while
  // the bank is taking the money back. Only a refunding decision is refused:
  // no_refund and replacement move nothing, so they stay available and are how an
  // admin closes a case whose money has already gone back.
  //
  // On a dispute specifically: Stripe's refund guidance says refunding while the
  // customer's bank raises a dispute can credit the customer twice, and lists
  // charge_for_pending_refund_disputed as a refund failure for that case
  // (https://docs.stripe.com/refunds). And amount_refunded counts refunds only, so
  // a dispute debit does not raise it (https://docs.stripe.com/api/charges/object):
  // the amount ceiling cannot stand in for this check.
  // A refunding decision on an order whose chargeback the shop lost: the bank has
  // already returned the buyer's money, so the decision closes the case without a
  // payout instead of refunding at the provider.
  let lostChargeback = false;
  if (check.refunds) {
    const state = order.refundStatus;
    // The payment as well as the row: the stamp is a fact about the payment, and a payment-only
    // drift is exactly the state the fan-out cannot reach. Asking only the column let a refunding
    // decision through on a payment whose money nobody could place.
    const unattributed =
      order.refundUnattributedAt ??
      (await driftStampFor(prisma, (order as { paymentIntentId?: string | null }).paymentIntentId));
    // "refunded" is not blocked on its own, on purpose. A case that refunded part
    // of an order leaves exactly that status behind, and reopening it must be
    // able to pay what is left: refusing every refunding outcome once the status
    // is set would make the amount cap unreachable and leave the rest of the
    // money owed with no way to pay it. The cap decides how much is left and
    // refuses with nothing_left when nothing is.
    //
    // The one "refunded" this guard answers is an order marked refunded with no
    // amount on record: every path that records an amount records refundedMinor
    // too, so an absent amount is a full refund from a path that did not, and
    // asking a provider to refund an exhausted charge fails the decision and
    // strands the order behind it.
    const refundedWithNoAmount =
      state === "refunded" && !(Number(order.refundedMinor ?? 0) > 0);
    // A chargeback outranks a refunding decision, and this order's own refund status
    // cannot say so: the dispute handler leaves a queued refund's status alone so a
    // won dispute can resume it, and a cash decision's "manual_pending" is not in the
    // list below on purpose - it is the reservation this lane writes. So a case
    // reopened on a chargeback the shop lost could still refund at the provider on a
    // payment the bank had already returned to the buyer: the buyer paid twice and the
    // seller's wallet once (row 1102). The guard is the one the two hand-payout routes
    // use, so all three lanes answer this state the same way.
    const disputeBlock = handPayoutBlockedByDispute(order as any);
    if (disputeBlock.blocked && !disputeBlock.lost) {
      await release();
      return { ok: false, code: 409, reason: "chargeback_dispute", message: disputeBlock.message };
    }
    if (disputeBlock.blocked && disputeBlock.lost) {
      // The bank returned the buyer's money, so no refund is owed on this order and
      // none may be sent. What the decision can still do is close the case on that
      // fact - except where the order's own refund state says money may still move or
      // has already moved, which is not a loss to write off but a person's problem.
      if (state === "pending" || state === "manual") {
        await release();
        return {
          ok: false,
          code: 409,
          reason: "chargeback_dispute",
          message: `The bank has taken this payment back through a chargeback, so the buyer already has the money and no refund is owed on this order. The refund the order still carries is ${
            state === "pending" ? "in the refund path" : "in a person's hands"
          }, so nothing was decided and nothing was sent: settle that refund's record first, then decide this case as no refund.`,
        };
      }
      if (state === "refunded") {
        await release();
        return {
          ok: false,
          code: 409,
          reason: "chargeback_dispute",
          message:
            "The bank has taken this payment back through a chargeback and the payment provider has already refunded this order, so the buyer has the money twice. Nothing was sent: the refund has to be recovered first.",
        };
      }
      // The provider is the fact the status word is not - and `unverified` is the only state here
      // where it can differ from what the row says. It is the status the settle sweep writes when it
      // could not read the provider, so a refund may be live at the provider while the row says
      // nothing about it. Closing the case on the loss nulls that status, and a null status is not
      // in `REFUND_SETTLED_ELSEWHERE`, so the refund settles afterwards, the webhook writes
      // "refunded", and the ledger's reversal is priced against the whole earning on top of the
      // chargeback debit this close wrote: one payment, two debits, and the buyer paid twice as well.
      //
      // Scoped to that state on purpose, and the other states are why. `pending` and `manual` are
      // refused above in their own words; `manual_pending` is deliberately allowed through, because
      // it is the reservation this lane writes and the money never left this platform - the provider
      // has nothing to say about a hand payout nobody sent, so asking it there would refuse a close
      // over a question that has no answer to give. A row with no status at all has no refund
      // recorded, so nothing can be live either.
      //
      // The reconciliation close asks the same question and refuses these three states in these
      // words (packages/utils/reconciliation-chargeback.ts): the two routes record the same loss.
      if (order.paymentIntentId && state === "unverified") {
        let providerState = "unknown";
        try {
          // Required here rather than imported at the top: processRefund builds a Stripe client at
          // module load, and a deployment with no card key must still be able to load this module.
          // The same shape the hand-payout settle above uses.
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { refundAtProvider } = require("./processRefund") as typeof import("./processRefund");
          const reading = await refundAtProvider({
            id: order.id,
            paymentMethod: order.paymentMethod ?? null,
            paymentIntentId: order.paymentIntentId,
            total: order.total ?? 0,
          });
          providerState = reading.state;
        } catch {
          providerState = "unknown";
        }
        const providerRefusal = lostChargebackProviderRefusal(providerState);
        if (providerRefusal) {
          await release();
          return { ok: false, code: 409, reason: "provider_refund_unsettled", message: providerRefusal };
        }
      }
      lostChargeback = true;
    }
    // One sentence for one situation. The hand-payout route refuses this same row with
    // these same words (settleManualRefund, above), and both read the one constant. It is
    // placed before the shared refusal below so a marked row is never described as "in a
    // person's hands" or "already being processed": those name a state that is true of the
    // row and silent about the refund nobody can place, and the mark is the fact that
    // decides whether any figure on this row can be trusted.
    if (unattributed) {
      await release();
      return {
        ok: false,
        code: 409,
        reason: "order_refund_blocked",
        message: orderRefundUnattributedMessage(order.openCaseId),
      };
    }
    const blocked =
      state === "disputed" ||
      state === "manual" ||
      state === "pending" ||
      refundedWithNoAmount;
    if (blocked) {
      await release();
      if (state === "disputed" && lostChargeback) {
        // The status says "disputed" and the loss is recorded: the bank has ruled and returned
        // the money, which the guard above has already read (lostChargeback). The refusal stands,
        // because nothing may be sent on this order, but the present tense would name a decision
        // that has been made. The shared suffix is not used here either: it offers settling the
        // payment by hand, which is the one exit the hand-payout guard refuses on this row.
        return {
          ok: false,
          code: 409,
          reason: "order_refund_blocked",
          message:
            "The bank has taken this payment back through a chargeback and the loss is recorded on this order, so the buyer already has the money. No refund was issued and the case is still open: decide it as no refund.",
        };
      }
      const why =
        state === "disputed"
          ? "The payment on this order is under a bank dispute, so the money is not ours to refund."
          : refundedWithNoAmount
            ? "This order has already been refunded."
            : state === "manual"
              ? "A person is already settling a refund on this order."
              : "A refund on this order is already being processed.";
      return {
        ok: false,
        code: 409,
        reason: "order_refund_blocked",
        message: `${why} No refund was issued and the case is still open: decide it as no refund or a replacement, or settle the payment by hand.`,
      };
    }
  }

  // Which lines this decision is giving back, and what each one took. Resolved
  // before the refund-state guard and before any provider call, so a line list
  // that cannot be paid out is refused without moving money.
  //
  // The allocations earlier decisions on this order already made are read from
  // their case events rather than from the case row: a reopened case keeps only
  // its latest decision in decisionLines, and its earlier one is the event. The
  // event is written once per decision in the transaction that decides it, so a
  // replayed decision cannot add a second allocation here.
  let decisionLines: DecisionLineAllocation[] = [];
  if (check.refunds) {
    // Both types `order_items.orderId` holds, through the same match the case reads below use:
    // a line written with a plain string is invisible to the typed filter, and its absence caps
    // this allocation at zero - a full refund refused on an order that has lines, which is the
    // permissive direction wearing a refusal's clothes.
    const lines = await readOrderItemsEitherType(prisma, existing.orderId);
    // Every case on the order, in both types the column holds: a case stored with a plain
    // string orderId is invisible to the typed filter, and its absence is silent in two
    // places at once - its id never reaches the case_events read below, so the allocation
    // its decision made is not subtracted from the cap, and its reopenedAt never reaches the
    // fold, so a round it killed still counts. Either way the next decision on this order can
    // give the same lines back a second time.
    const cases = await readOrderCases(prisma, existing.orderId);
    const earlierDecisions = cases.length
      ? await prisma.case_events.findMany({
          where: {
            caseId: { in: cases.map((row) => row.id) },
            kind: { in: ["decision", "auto_decision"] },
          },
          select: { caseId: true, metadata: true, at: true },
        })
      : [];
    // Only a live commitment counts against the lines. A decision whose round was
    // reopened is dead: the reopen took the reservation it put on the order back off
    // (the reopen route releases it in the same transaction that moves the status),
    // so the money it allocated never moved and the next decision on that case has to
    // be able to name the same lines again. Counted, an abandoned round caps every
    // later refund at zero and a case reopened to correct a decision can never refund
    // the order at all (row 1440). A decision made after the reopen belongs to the
    // new round and counts as usual, which is what keeps the cap working for a second
    // genuine refund on the same lines.
    const reopenedAtByCase = new Map(cases.map((row) => [String(row.id), row.reopenedAt ?? null]));
    const liveDecisions = earlierDecisions.filter((event) => {
      const reopenedAt = reopenedAtByCase.get(String(event.caseId));
      if (!reopenedAt) return true;
      // The round the decision was written under, when it recorded one. Two clock reads can
      // land in the same millisecond - a reopen and the decision it follows, or the decision it
      // abandons - and a comparison of instants cannot tell those apart. The generation is the
      // same number the refund key carries, and a decision records the one it was written
      // under, so the two writes are compared as values rather than as two reads of a clock.
      const recorded = (event.metadata as any)?.generation;
      if (typeof recorded === "number") return recorded === caseGeneration(reopenedAt);
      // Rows written before a decision recorded its generation: the clock is all there is, and
      // this is the comparison they were written under.
      const decidedAt = event.at ? new Date(event.at).getTime() : 0;
      return decidedAt >= new Date(reopenedAt).getTime();
    });
    const resolved = allocateDecisionLines({
      outcome: input.outcome,
      refunds: check.refunds,
      amountMinor: check.amountMinor,
      lineIds: input.lineIds ?? null,
      lines,
      orderTotalMinor,
      takenMinor: takenMinorFromDecisions(liveDecisions),
    });
    if (!resolved.ok) {
      await release();
      const cap = (resolved.capMinor / 100).toFixed(2);
      const message =
        resolved.reason === "lines_required"
          ? "A partial refund has to name the order lines it gives back, so the money comes off the products that returned and not off every product in the order."
          : resolved.reason === "unknown_line"
            ? "One of the lines this refund names is not a line of this order."
            : cap === "0.00"
              ? "The lines this refund names have nothing left to refund: what the buyer paid for them has already been given back."
              : `The lines this refund names hold ${cap} EGP that has not been refunded, so a refund of them cannot be more than that.`;
      return { ok: false, code: 400, reason: resolved.reason, message };
    }
    decisionLines = resolved.allocations;
  }

  // The key belongs to this decision, not to the case: a reopened case is a new
  // decision and must be able to refund again, while a retry of one decision
  // replays instead of refunding twice.
  const generation = round;
  const refundKey = caseRefundKey(input.caseId, generation);

  let refundStatus = "none";
  // The structured close reason, for the same reason the status and the reference are set
  // together: the lost-chargeback arm closes the case without a payout, and the seller's card
  // can only say so if the writer records it as a value rather than in prose.
  let refundCloseReason: string | null = null;
  // What the provider said about this attempt, as opposed to whether the call returned. "refused"
  // is an answer that no money moved; "unknown" is a call that never came back. The case records
  // them as different states, because one is a failure a person can act on and the other is a refund
  // that may already have landed.
  let providerOutcome: "refused" | "not_sent" | "unknown" | null = null;
  let providerName: string | null = null;
  let providerReference: string | undefined;
  // The provider's own handle for the refund, kept apart from `providerReference` because that
  // one is also written with the platform's own marker for a lost chargeback. Only a refund the
  // provider actually answered carries an id, and only an id can be matched against the order's
  // refundSettledIds when the refund later fails.
  let providerRefundId: string | null = null;
  let providerError: string | null = null;
  // Set inside the transaction when the lost-chargeback close cannot release the
  // reservation it found; the refusal is returned after the rollback. A box rather
  // than a bare let: the write happens inside a callback, and TypeScript's flow
  // analysis reads a let that no code in this scope assigns as always null.
  const lostRefusal: { current: { reason: string; message: string } | null } = { current: null };
  if (lostChargeback) {
    // The case's own record: settled without a payout, because the bank returned the
    // buyer's money. Not "refunded" - nothing was refunded - and not the reservation's
    // "manual_pending", which would put the order back in the refund queue asking for
    // a payout that will never happen.
    refundStatus = "manual_settled";
    refundCloseReason = CASE_REFUND_CLOSE_REASON.chargebackClosedWithoutPayout;
    providerReference = CASE_CHARGEBACK_DECISION_REFERENCE;
  }

  if (check.refunds && !lostChargeback) {
    const lookup = resolveProvider(order.paymentMethod);
    if (!lookup.ok) {
      await release();
      return { ok: false, code: 400, reason: lookup.reason, message: lookup.message };
    }
    providerName = lookup.provider.name;

    // The claim is re-checked and extended here, at the last moment before money
    // can move, rather than inside the transaction that writes the result.
    //
    // The TTL is the whole problem: a claim that expires during the provider call
    // lets a second decision take it, and both then refund under the same key - one
    // ledger row, two payments, and refundedMinor short by the difference, which
    // nothing in the ledger shows. Checking here means a decision that has lost the
    // claim stops before the provider, so nothing has moved and there is nothing to
    // record. Extending here means the claim cannot expire underneath a refund that
    // is already in flight.
    //
    // Redis unreachable counts as lost: stopping before money moves is the safe
    // direction, and it is why this check is not inside the transaction, where an
    // unreachable Redis would leave the decision unable to tell whether it owns the
    // case at all.
    // A chargeback can land between the guard read above and this call, and this is
    // the call that moves money. So the guard is asked again immediately before the
    // provider is touched: a loss recorded in that window refuses the decision with
    // nothing sent. It cannot close the window - only a lock on the order could - but
    // this is the last point where sending a refund on a payment the bank has just
    // returned is still preventable, and after it the money is out and the only honest
    // thing left is to record it.
    const beforeProvider = await prisma.orders.findUnique({
      where: { id: existing.orderId },
      select: {
        needsReconciliationAt: true,
        reconciliationReason: true,
        reconciliationKind: true,
        chargebackLostAt: true,
        chargebackLostMinor: true,
        // Read here for the order's own refund record, written below when a provider cannot send:
        // the cap the cancel door queues is priced from these three, so the case door reads them
        // from the same row rather than pricing a second figure.
        total: true,
        refundedMinor: true,
        refundSettledMinor: true,
      },
    });
    const disputeBeforeProvider = handPayoutBlockedByDispute(beforeProvider as any);
    if (disputeBeforeProvider.blocked) {
      await release();
      return {
        ok: false,
        code: 409,
        reason: "chargeback_dispute",
        message: disputeBeforeProvider.lost
          ? "A chargeback was recorded on this payment while this decision was being made, so the bank has already returned the buyer's money and no refund was sent."
          : disputeBeforeProvider.message,
      };
    }

    const stillOurs = await claim.stillOurs().catch(() => false);
    const extended = stillOurs ? await claim.extend(PROVIDER_CLAIM_MS).catch(() => false) : false;
    if (!stillOurs || !extended) {
      await release();
      return {
        ok: false,
        code: 409,
        reason: "decision_in_progress",
        message:
          "This case is being decided by another request, or the claim on it could not be confirmed. Nothing was refunded. Try again in a moment.",
      };
    }

    try {
      const result = await lookup.provider.refund({
        order: {
          id: order.id,
          paymentMethod: order.paymentMethod ?? null,
          paymentIntentId: order.paymentIntentId ?? null,
          total: order.total ?? 0,
        },
        amountMinor: check.amountMinor,
        idempotencyKey: refundKey,
      });
      providerReference = result.reference;
      providerRefundId = result.reference ?? null;
      // The answer, not the fact that the call returned. processRefund throws for a refund Stripe
      // answered failed or canceled, and the wrapper turns that answer into a result, so a returned
      // result can be a refusal and a throw is left meaning only "nobody knows".
      providerOutcome = result.answer === "refused" ? "refused" : null;
      // A manual answer is a hand payout only when nothing about the provider has to be read
      // first. `manual` covers six facts and four of them leave the provider unknown or already
      // holding money, so a row recorded `manual_pending` for those offers a person a payout with
      // nobody having read the provider - which is the double-pay shape #2204 closed on the order
      // side, one door over. Those arms record `unverified`, whose settle refusal already says
      // there is nothing to settle as paid until the provider has been read.
      refundStatus = result.manual
        ? handPayableWithoutRead(result.manualReason)
          ? "manual_pending"
          : "unverified"
        : result.refunded
          ? "refunded"
          : result.pending
            ? "pending"
            : "failed";
      // The sentence the person acts on comes from the reason, so the row carries it. A null
      // refundError on a manual_pending row was how a row with nothing read read as a plain
      // hand payout.
      if (refundStatus === "failed" || refundStatus === "unverified") providerError = result.message;
    } catch (error: any) {
      providerError = String(error?.message || error);
      // A throw that says nothing was sent is not an unreadable answer: the provider was never
      // asked, so the money certainly did not move and a person can send the refund. Recorded as
      // "unknown" it told an admin to reconcile with a provider nobody had called, which is a
      // different next action for a different problem. The flag is read rather than the error's
      // class, so any provider that cannot send can carry it.
      providerOutcome = error?.refundNotSent ? "not_sent" : "unknown";
      refundStatus = "failed";
    }

    // A provider that says no, or a call that never came back, is a failure of the decision,
    // not a decision. It leaves the case undecided with the failure recorded and the claim
    // released, so the same decision can be made again.
    if (refundStatus === "failed") {
      const message = providerError || "The provider did not refund the money.";
      // Three facts can bring a decision here, and the case must not record them as one.
      //   refused - the provider answered, and its answer was no: a failed or canceled refund. No
      //     money moved, and asking again returns the same answer, because the retry keeps this
      //     decision's own idempotency key and the provider answers a repeated request with the
      //     refund it already made (processRefund's recovery comment says the same about a fresh
      //     key: it would just return the failed refund again).
      //   unknown - the call threw and never carried a provider answer: a timeout, a lost
      //     connection, a provider 500. Nothing is known; the refund may have gone through with
      //     only the answer lost. This is the one case where deciding again is the right advice,
      //     and the same key is what makes it safe even if the first attempt landed.
      //   not_sent - the call threw a marker saying the provider was never asked, because it is not
      //     set up. Nothing was sent and nothing can be: that is a definite no, so it is `failed`
      //     with the two above rather than an unknown. It keeps its own word in the kind's note, the
      //     notice and the response, because "we never asked" and "we asked and it said no" are
      //     fixed by different people.
      // So the state, the event kind and the response all follow the answer rather than the branch,
      // and a returned result the wrapper did not type reads as unknown: a provider nobody can
      // quote is not a provider that said no.
      const refused = providerOutcome === "refused";
      const notSent = providerOutcome === "not_sent";
      const recordedStatus = refused || notSent ? "failed" : "unverified";
      // The case and its log commit together or not at all. They were two writes on the bare
      // client, and this was the only mover of the case's refund status in the tree outside a
      // transaction. The old path was not a clean 502 either: a throw from the event insert
      // propagated after the case row had already been written, so the case kept a state with
      // no event to explain it and the lease below was never released. Now nothing claims an
      // attempt that has no event, and the provider call stays outside the transaction on
      // purpose - it is the network step, and holding a transaction open across a provider
      // timeout would lock the case row for the length of that timeout.
      //
      // This exception does not claim money moved, and it writes no figure: no money moved as far as
      // this decision knows, the decision's reservation is only written in the final transaction
      // after a provider answer, and a refunding decision is refused on an order that already holds
      // a refund state.
      //
      // It does write the order in one case, and that is the `notSent` arm below: a provider that
      // cannot send is not a failed attempt at one, it is a refund a person has to send, so the
      // order records the same hand refund the cancel door records for that rail. That write is
      // guarded on an order whose refund status is unset, and it moves no money - it names the debt
      // the queue reads, priced by the door's own function and pinned to the figures it read.
      //
      // The lease is released in the finally, after the record settles. It is extended to
      // PROVIDER_CLAIM_MS (two minutes) immediately before the provider call above, so without
      // this a database fault here would leave the case answering "a decision for this case is
      // already being processed" for up to two minutes after nothing was running and nothing
      // had been recorded. release() is a compare-and-delete that logs a Redis failure instead
      // of throwing (cron-lock.ts:85-98), so it cannot mask the database error this path is
      // carrying out. The database error still propagates - 502 is returned only when the pair
      // commits.
      // Set when this run's committed transaction is the one that recorded the outcome, so the
      // notice below is sent by exactly one run of exactly one attempt. The stamp is the case's
      // own (refundOutcomeNotifiedAt), not the order's: one order can carry more than one case over
      // its life, and the order fields this path can write - the hand refund the `notSent` arm
      // records - are the order's state rather than a record of which attempt told anybody.
      let recordedOutcomeThisRun = false;
      try {
        await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          await tx.order_cases.update({
            where: { id: input.caseId },
            data: { refundStatus: recordedStatus, refundError: message, refundProvider: providerName },
          });
          if (notSent) {
            // A provider that cannot send is not a failed attempt at one: it is a refund a person
            // has to send, which is the word the refund queue reads (`manual`). The cancel door
            // records exactly this shape on the order, priced by the same function, so one rail
            // answers with one vocabulary whichever door the buyer came through - `failed` on the
            // case said the provider tried, and on this rail there is no provider to try.
            //
            // Guarded on an order whose refund status is unset: the order's status is what the queue
            // and the buyer both read, so a second decision must not replace one another path already
            // set. A row that carries money and no status - a settlement that recorded its amount and
            // left none - is one this write can land on, and the sentence says that rather than
            // claiming the row carries no refund record at all. The case keeps its own record either way.
            const queued = refundCapThisCancelQueues(beforeProvider as any);
            const queuedOrderWrite = await tx.orders.updateMany({
              // The cancel door's own where, from the module that prices the cap, rather than a second
              // document written here. The status arm is `unset("refundStatus")`, which matches both
              // shapes this collection holds: checkout writes the column as null on every order it
              // creates, and the orders created before that write carry it absent, where a bare null
              // matches neither. So this write is guarded on an order whose refund status is unset or
              // absent, which is what the sentence above claims and what the queue reads.
              //
              // The two figures the cap and its base were priced from go in as separate AND entries,
              // each pinned to the row it was read from: the provider call sits between that read and
              // this write, so a settlement that moved the marker in that window matches nothing
              // rather than queueing a stale cap for a person to pay by hand. They are separate
              // entries because both can be unset at once - the ordinary order that was never
              // refunded - and two OR clauses spread into one object would leave only the second.
              where: refundRecordWhere({
                orderId: existing.orderId,
                statusAsRead: null,
                refundedMinor: beforeProvider?.refundedMinor ?? null,
                refundSettledMinor: beforeProvider?.refundSettledMinor ?? null,
              }),
              data: {
                refundStatus: "manual",
                // The refusal stamp goes with the state. This write puts the row into a manual
                // obligation of its own - a case decided the refund has to be paid by hand - and that
                // obligation is not the one a provider refused: the stamp, if the row still carries
                // one, records an earlier attempt. Left in place it pairs with this `manual` and the
                // buyer is told the provider refused the refund the page is describing. The kind goes
                // with it for the same reason and one level deeper: `providerRefusalOf` reads the kind
                // before the stamp, so a kind left behind here would name a refusal this write erased.
                refundProviderRefusedAt: null,
                refundRefusalKind: null,
                // The cap and the source beside it, in one spread, with the source spelled as a literal:
                // a figure written here whose source is a ternary is a finding in
                // `refund-owed-source-writes.spec.ts`, which is the check that caught the one this
                // replaces. The words in this comment do not spell the field and its value, because that
                // census reads the file's raw text and counts a comment as a stamp.
                //
                // The empty branch writes the three fields as nulls rather than omitting them, and that
                // is not tidiness: Prisma sets the fields it is given and leaves the rest alone, so an
                // omission on a row that already carries a cap would leave that cap standing under a
                // decision that priced none. A row like that exists - the clear that records a person's
                // own figure writes the cap and its source without touching the status
                // (`cases.ts:2716`), and this write's guard admits exactly that shape.
                ...(queued.owedMinor === null
                  ? { refundOwedMinor: null, refundOwedSource: null, refundSettledBaseMinor: null }
                  : {
                      refundOwedMinor: queued.owedMinor,
                      refundOwedSource: "cap",
                      refundSettledBaseMinor: queued.baseMinor,
                    }),
                refundNote:
                  "The refund needs a person: this order's payment method has no provider that can send it.",
              },
            });
            // The log entry that says what this write says. The cap above is money the shop owes and
            // has not sent, which is what `refund_committed` means; without it the fold's
            // `committedMinor` never hears about a commitment this door recorded, and a surface
            // reading the fold reports nothing owed on a row that carries one.
            if (queuedOrderWrite?.count === 1 && queued.owedMinor !== null) {
              const committedInLog = await recordOrderEventOnly(tx, {
                orderId: existing.orderId,
                kind: "refund_committed",
                actorType,
                actorId: input.actorId ?? null,
                discriminator: "case-not-sent-queued",
                position: "rowVersion",
                data: { amountMinor: queued.owedMinor, window: "manual", caseId: input.caseId },
              });
              // The result is read, not only awaited. `recordOrderEventOnly` answers `count: 0`
              // for two states, and `seq` is what separates them: a key the log already holds is a
              // redelivery, which appends nothing on purpose, and `seq: null` is a claim that
              // matched no row, which is the row moving under this transaction. Only the second is
              // a fault, and it is the one nothing downstream can see: the cap above is money the
              // shop owes, and a surface that reads the fold reports nothing owed on a row that
              // carries a figure. So the transaction is rolled back and the cap write goes with
              // it, rather than committing an obligation whose record does not exist.
              if (committedInLog.count !== 1 && committedInLog.seq === null) {
                throw new Error(
                  `order ${existing.orderId}: the commitment was priced and written, but its log entry matched no row, so nothing is committed - a cap the fold cannot see is money nobody is told the shop owes`,
                );
              }
            }
          }
          const claimedNotice = await tx.order_cases.updateMany({
            where: { id: input.caseId, refundStatus: recordedStatus, AND: [unset("refundOutcomeNotifiedAt")] },
            data: { refundOutcomeNotifiedAt: now },
          });
          recordedOutcomeThisRun = claimedNotice?.count === 1;
          await tx.case_events.create({
            data: {
              caseId: input.caseId,
              at: now,
              actorType,
              actorId: input.actorId,
              // The kind is the fact, not the branch. "refund_failed" is the vocabulary's word
              // for a refund that did not happen at the provider, and it covers the never-sent arm
              // too: the state and the kind answer the same question, and the note is where the two
              // ways of failing are told apart. The unknown case has its own kind, because the
              // admin's timeline reads the kind and would otherwise print "The refund failed at
              // the payment provider" about a provider that never answered.
              kind: refused || notSent ? "refund_failed" : "refund_unverified",
              fromStatus: existing.status,
              toStatus: existing.status,
              reasonCode: input.reasonCode ?? null,
              note: `${notSent ? "The provider was never asked, because it is not set up, so no refund was sent" : refused ? "The provider answered that no refund was made" : "The provider could not be read, so whether the money moved is unknown"}: ${message}`.slice(0, 500),
            },
          });
        });
      } finally {
        await release();
      }
      if (recordedOutcomeThisRun) {
        // After the commit, and never inside it: a notice that fails must not undo the record of
        // an outcome the provider already produced.
        await notifyAdminsRefundOutcomeUnconfirmed({
          db: prisma as any,
          caseId: input.caseId,
          orderId: existing.orderId,
          // The queue identifies a row by order, case type and opened date, not by id: an order can
          // carry two cases, and two notices naming only the order are two notices an admin cannot
          // tell apart.
          caseType: (existing as { type?: string | null }).type ?? null,
          arm: notSent ? "not_sent" : refused ? "failed" : "unverified",
          message,
        });
      }
      return {
        ok: false,
        code: 502,
        reason: refused || notSent ? "refund_failed" : "refund_unverified",
        message: notSent
          ? `The refund did not go through: ${message} Nothing was asked of the payment provider, because it is not set up for this order, so no money moved. The case is still open and a person has to send this refund.`
          : refused
            ? `The refund did not go through: ${message} The provider answered, so no money moved. The case is still open, but deciding it again asks the provider for the same refund and gets the same answer: a person has to send it.`
            : `We could not confirm the refund: ${message} The case is still open and can be decided again; nothing is counted as refunded until the provider confirms it.`,
      };
    }
  }

  try {
    // The transaction is retried on a write conflict, and only the transaction.
    // The provider call above already moved any money and its refundKey keeps a
    // replay from refunding twice, so re-running these writes cannot refund twice
    // and cannot leave a ledger row behind from an attempt that lost.
    // Set when this run's committed transaction is the one that put the order into
    // "manual_pending". Only that run may tell anybody: the notification happens
    // after the commit, and a second run of the same decision must not repeat it.
    let leftManualPendingRefund = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let outcome: any = null;
      try {
        outcome = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          if (lostChargeback) {
            // Nothing is refunded here, so nothing is recorded as refunded. What the
            // reservation an earlier decision on this case left on the order claims is
            // a payout that will never happen, so it is released - under the same rule
            // the hand-settle route uses: only when this case is the order's only one
            // holding money, because refundedMinor is a pooled figure and releasing
            // "this case's amount" out of it could take another case's money with it.
            // Both types of orderId: a case the typed read cannot see still holds money in the
            // pooled figure this release would take from.
            const otherHolding = await countOrderCasesWhere(tx, existing.orderId, (row) =>
              row.id !== input.caseId && ((HOLDING_CASE_STATUSES as readonly string[]).includes(String(row.status)) || isRefundState(row.refundStatus, RESERVATION_HOLDING_REFUND_STATUSES)),
            );
            if (Number(otherHolding) > 0) {
              lostRefusal.current = {
                reason: "reservation_not_attributable",
                message:
                  "This order has more than one case still holding its refund, so the amount it records as refunded cannot be attributed to this one. A case counts whether it is still open or it still has a refund reserved on it, so a closed case with a reservation counts too. Nothing was written: releasing it here could take another case's reservation with it. Settle or close the other case first, then close this one.",
              };
              return;
            }
            const freshOrder = await tx.orders.findUnique({
              where: { id: existing.orderId },
              // The settled marker is read here for the same reason the settle arm reads it: the
              // release below may not take the committed figure below money that actually moved.
              select: { refundedMinor: true, refundStatus: true, refundSettledMinor: true },
            });
            const reserved = Math.max(0, Math.round(Number(freshOrder?.refundedMinor ?? 0)));
            const movedMinor = Math.max(0, Math.round(Number(freshOrder?.refundSettledMinor ?? 0)));
            // The amount this case recorded, not the whole pooled figure: a real refund
            // recorded before this case keeps its own status, and what this case kept
            // is exactly its last decision's amount.
            const releaseMinor = Math.min(
              reserved,
              Math.max(0, Math.round(Number(existing.decisionAmountMinor ?? 0))),
            );
            // What the release below leaves on the row, computed once. The status write at the end
            // of this arm prices from this figure and not from the read above it: a close that
            // takes the whole reservation off a row leaves nothing refunded, and pricing the status
            // from the pre-release read wrote "refunded" with the released amount settled beside a
            // column the same close had just emptied - a refund on a row where nothing went back,
            // and the drift the nightly replay reports. The other three closes already price this
            // way (the reconciliation arms from `refundedMinor - releaseMinor`, the reopen clear
            // from a re-read inside the transaction, the settle arm from `committedAfterRelease`).
            const committedAfterRelease =
              releaseMinor > 0 ? Math.max(reserved - releaseMinor, movedMinor) : reserved;
            if (releaseMinor > 0) {
              // Row 2035, the same clause as the settle arm above and for the same reason.
              // The guards above read the status from a read outside this transaction and
              // this write reads `freshOrder` inside it, so a refund landing in between can
              // make the row "refunded" after they passed; the clause is what asks the
              // question at the write. A zero count throws below rather than passing.
              const releasedReservation = await writeRefundedMinor({
                tx,
                orderId: existing.orderId,
                // The claim this write's own `where` made, moved into the writer rather than
                // dropped: the figure the release was priced from, and the state a reservation
                // sits in. The marker it was floored against is the writer's own pin, and
                // `atLeastMinor` is that same figure, so a row that moved makes this match
                // nothing exactly as the where did - the write is a compare-and-set on both
                // figures rather than on one.
                expectMinor: reserved,
                where: { refundStatus: reservationHoldingStatusClause(freshOrder?.refundStatus) },
                value: committedAfterRelease,
                atLeastMinor: movedMinor,
                data: {
                  refundOwedMinor: null,
                  refundSettledBaseMinor: null,
                  refundNote: null,
                },
              });
              if (!releasedReservation.ok) {
                throw new Error(
                  "the order this case reserved money on moved while the case was being closed, so nothing was written",
                );
              }
              // The reservation came off with no payout behind it, and the order's log says so:
              // the movement is what the write above took, and the key is this decision's, so a
              // retried transaction finds its row instead of appending a second release.
              await recordRefundMovementIn({
                tx,
                orderId: existing.orderId,
                movementMinor: Math.max(reserved - releaseMinor, movedMinor) - reserved,
                discriminator: `${caseDecisionRefundEventId(input.caseId, generation)}:released:lost`,
                actorType: "admin",
                actorId: input.actorId ?? null,
              });
            }
            // The order stops asking for a refund that will never be sent. Matched on
            // the value this transaction read rather than on the literal the gate trims
            // to: a stored "manual_pending " passes a trim and misses a literal, and the
            // transaction would then carry on to record the loss and the debit over an
            // order still sitting in the refund queue asking for money that is never
            // coming - the dead end this arm exists to close, in a second place. With
            // the value in the clause this is a compare-and-set, so a zero count means
            // the row is not the one this transaction read, and the whole close rolls
            // back rather than half-committing.
            const refundStatusRead = freshOrder?.refundStatus ?? null;
            if (String(refundStatusRead ?? "").trim() === "manual_pending") {
              // The notice stamp goes first, in its own compare-and-set: this arm is
              // one of the places a hand refund's money question ends without a refund
              // status to carry the clear, and the status write below changes the value
              // the clear matches on. Its count decides whether the rest may run.
              const rearmed = await tx.orders.updateMany({
                where: { id: existing.orderId, refundStatus: refundStatusRead },
                data: { refundNotifiedAt: null },
              });
              if (rearmed.count !== 1) {
                throw new Error(
                  `the notice stamp on order ${existing.orderId} could not be cleared: the row was not the one this transaction read`,
                );
              }
              // The status this close writes, decided from the row's own figure (row 4,439): a
              // `manual_pending` row that carries a real refund keeps it priced, and the marker
              // records that the provider reported none while the row's own record says there was
              // one. A row with no figure is cleared exactly as before.
              const refundClose = refundCloseWrite({
                refundedMinor: committedAfterRelease,
                refundSettledMinor: freshOrder?.refundSettledMinor ?? null,
                providerSaidNone: true,
              });
              const cleared = await tx.orders.updateMany({
                where: { id: existing.orderId, refundStatus: refundStatusRead },
                data: {
                  ...(refundClose.keepsStatus
                    ? {
                        refundStatus: "refunded",
                        refundSettledMinor: refundClose.settledMinor,
                        ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}),
                      }
                    : { refundStatus: null }),
                },
              });
              if (cleared.count !== 1) {
                throw new Error(
                  `the refund status on order ${existing.orderId} was not the one this transaction read, so nothing was written`,
                );
              }
            }
            // The seller's side of the loss. The debit is derived from the loss the
            // reconciliation close recorded on the order, its key is one per order, so
            // an order that already carries the row writes nothing.
            await syncSellerLedgerInTransaction(existing.orderId, tx, {
              refundEventId: "chargeback-lost",
            });
          }
          // refundedMinor is a running total that another caller - a case's manual
          // clear, the webhook - may have moved since the read before the provider
          // call, and on a card refund that read is a network round trip old. The
          // add is therefore guarded inside the transaction and the total is read
          // there, so the sum is the sum and not the later value.
          // What the order reads as refunded once this decision's amount is on it, kept for
          // the log line below: whether the money that moved is the whole order or part of it
          // is the one fact the fold cannot work out for itself.
          let refundedTotalAfterDecision = 0;
          // What the column actually moved, which is not always the decision's amount: the column
          // is capped at the order's total and absorbs what an existing commitment covers. The
          // append below states this figure rather than `check.amountMinor`.
          let refundMovementAfterDecision = 0;
          if (check.refunds && !lostChargeback) {
            const recorded = await recordRefundedMinor({
              tx,
              orderId: existing.orderId,
              amountMinor: check.amountMinor,
              orderTotalMinor: orderTotalMinorOf(order.total),
              // The provider's own handle, and the payment it sits on, so this money is counted
              // by identity rather than by amount. Without them the id arm below was unreachable
              // from every caller, and a refund that later failed could not be released: the
              // failure carries the provider's id and the row held nothing to match it against.
              refundId: providerRefundId,
              paymentIntentId: order.paymentIntentId ?? null,
              // THIS IS THE ONE PLACE THE CAP DOES NOT REFUSE, and it must stay
              // that way. A card refund has already left by the time this
              // transaction runs, and refusing to record it would leave real money
              // off the books and payable again - the worse failure by far.
              // Over-recording only blocks a future refund and a person can correct
              // it; under-recording lets the same money go out twice. A cash refund
              // has not left yet, so the cap does apply to it here: this call
              // records the amount as a reservation, and `moneyMoved: false` is what
              // makes it refuse when the order has no room left. The settle that
              // follows does not record an amount - it verifies this reservation and
              // refuses with `not_reserved` when it is gone (settleManualRefund) -
              // so a write there would count the same payout twice.
              // Two questions, two answers: the cap is about the refund being owed (committed),
              // and the marker is about the money having left (settled). `pending` is committed
              // and not settled, which is the whole of this change.
              moneyMoved: refundCommittedByStatus(refundStatus),
              moneySettled: moneySettledByStatus(refundStatus),
            });
            if (!recorded.ok) {
              // A lost race is the only thing the retry can fix. A cap refusal is
              // an answer: telling the admin a write conflict happened when the
              // money simply is not there is a sentence about nothing.
              // A suppression is not a lost race: the money is already on the row, counted as a
              // movement with no provider id, so this decision has nothing to add and nothing to
              // retry. Treated as recorded at the figure the row already carries, which is what the
              // rest of this branch reads.
              if (recorded.reason === "already_counted") {
                refundedTotalAfterDecision = recorded.alreadyRefunded;
              } else if (recorded.reason === "conflict") {
                throw Object.assign(new Error("refundedMinor was written by another caller"), { code: "P2034" });
              } else {
                return { capRefusal: recorded };
              }
            }
            if (recorded.ok) refundedTotalAfterDecision = recorded.refundedTotal;
            if (recorded.ok) refundMovementAfterDecision = recorded.movementMinor;
            if (recorded.ok && recorded.overTotal) {
              // A log line is read by whoever reads logs. The admin who decided the
              // case needs to see that this order went past its total, so it is a
              // case event too.
              logger.warning(
                `Order ${existing.orderId} is recorded past its total after case ${input.caseId} refunded ${check.amountMinor}: refundedMinor is now ${refundedTotalAfterDecision}. Money moved, so it is recorded; a person should look.`,
              );
              await tx.case_events.create({
                data: {
                  caseId: input.caseId,
                  at: now,
                  actorType: "system",
                  actorId: null,
                  kind: "refund_over_total",
                  amountMinor: check.amountMinor,
                  note: refundOverTotalNote({
                    orderId: existing.orderId,
                    subject: "This decision",
                    committedRawMinor: recorded.committedRawMinor,
                    pastTotalMinor: recorded.pastTotalMinor,
                    orderTotalMinor: orderTotalMinorOf(order.total),
                  }),
                },
              });
            }
          }
          // The case row is written only if it is still the row this decision read.
          // The Redis claim makes two decisions on one case unlikely, but it is a
          // lease with a TTL and it is not the record: a reopen can land between
          // the read and this write, clear decidedAt and move the generation, and
          // an unconditional write here would then mark the reopened case decided
          // with a decision made for the round that ended. Pinning the status, an
          // undecided case and the generation means the loser matches nothing.
          const moved = await tx.order_cases.updateMany({
        where: {
          id: input.caseId,
          status: existing.status,
          ...((existing as any).reopenedAt ? { reopenedAt: (existing as any).reopenedAt } : {}),
          AND: [unset("decidedAt")],
        },
        data: {
          status: "decided",
          decidedAt: now,
          decidedBy: actorType === "admin" ? input.actorId : null,
          autoDecidedAt: input.auto ? now : existing.autoDecidedAt ?? null,
          decisionOutcome: input.outcome,
          decisionAmountMinor: check.amountMinor,
          // The current decision's allocation. The per-decision history is the
          // case event written below, which is what a reopen leaves behind.
          decisionLines: decisionLines.length > 0 ? (decisionLines as any) : null,
          reasonCode: input.reasonCode ?? null,
          refundStatus,
          refundProvider: providerName,
          refundReference: providerReference ?? null,
          refundCloseReason,
          // Kept on the case so the settlement of a cash refund writes its ledger
          // row under the same key the decision used.
          refundKey: check.refunds ? refundKey : null,
          refundError: providerError,
          fundsReleasedAt: now,
          // A decision is a new round of the case's life, and the overdue clock belongs to
          // the round that ended. Left set, a case reopened and decided again would carry the
          // first decision's stamp into the second: the refund queue would print "decided over
          // a day ago and no payout has been recorded" about a decision made minutes earlier,
          // and the sweep would never correct it - its page excludes a stamped row, so the new
          // decision would lose its whole day of grace. Same rule as escalatedAt and
          // sellerAnsweredAt in `reopenCase`: the writes that start a round clear the round's
          // stamps.
          handPayoutOverdueAt: null,
        },
      });
      if (moved?.count !== 1) {
        // Lost the row. The transaction is left with nothing written - the refund
        // record above rolls back with it - and the caller records what its own
        // provider call moved in a fresh transaction, keyed by the refund key it
        // already computed. See the catch below.
        throw Object.assign(
          new Error(`case ${input.caseId} was decided or reopened while this decision was being written`),
          { code: "CASE_MOVED" },
        );
      }
      // The decision's own write to the order row, so a decision and a cancellation cannot
      // both commit from one snapshot. The guarded release below matches the order only while
      // its money mark is this case's or unset, and a miss there is deliberately tolerated -
      // so without this a decision could commit having written nothing to the row a cancel
      // writes, and the two would never conflict. This one always matches, so the row is where
      // they collide: the loser aborts with P2034 and the cancel route retries once and then
      // answers 409. It touches the row and nothing else on it - no other case's field is
      // cleared to buy the conflict. In this transaction rather than after the commit, like
      // every other write here: a failure rolls the decision back instead of reporting a
      // failure for one already recorded, and a conflict retries this transaction whole.
      const touched = await tx.orders.updateMany({ where: { id: existing.orderId }, data: { updatedAt: now } });
      if (touched?.count !== 1) {
        // The order this decision is about did not take the write. The case row above is the
        // only write this depends on, and it would otherwise commit with the order untouched -
        // a decision recorded against an order that is not there, or that another writer moved
        // out from under it. Throwing rolls the whole decision back.
        throw Object.assign(
          new Error(`order ${existing.orderId} took no write while case ${input.caseId} was being decided`),
          { code: "ORDER_MISSING" },
        );
      }
      await tx.case_events.create({
        data: {
          caseId: input.caseId,
          at: now,
          actorType,
          actorId: input.actorId,
          kind: input.auto ? "auto_decision" : "decision",
          fromStatus: existing.status,
          toStatus: "decided",
          amountMinor: check.refunds && !lostChargeback ? check.amountMinor : null,
          // The audit trail of what this decision gave back, per line, in the
          // shape a ledger reads. The event already carries who decided, when,
          // the amount and the reason; this adds which lines and how the money
          // landed on them, so the allocation can be re-read years later without
          // recomputing it from an order that may have moved on.
          // The round this decision belongs to, recorded with the decision: the generation the
          // refund key is minted under, so a reader of the allocation can tell a decision made
          // before a reopen from one made after it without comparing two clock reads that may
          // share a millisecond. `lines` rides with it as before.
          metadata: {
            generation,
            ...(decisionLines.length > 0 ? { lines: decisionLines } : {}),
          } as any,
          reasonCode: input.reasonCode ?? null,
          note: lostChargeback
            ? `Not paid: the bank returned this payment to the buyer through a chargeback, so no refund was sent${
                input.note ? ` - ${input.note}` : ""
              }`.slice(0, 1000)
            : input.note ?? null,
        },
      });
      // The ledger records money that moved. A provider refund moved it now; a
      // cash payout has not happened yet, so its row is written when an admin
      // settles it, not here - and a lost chargeback moved nothing at all.
      if (check.refunds && !lostChargeback && refundCommittedByStatus(refundStatus)) {
        await tx.ledger_entries.create({
          data: {
            orderId: existing.orderId,
            caseId: input.caseId,
            account: "platform",
            entryType: "refund",
            amountMinor: check.amountMinor,
            currency: "EGP",
            direction: LEDGER_DIRECTION.debit,
            reference: providerReference ?? null,
            idempotencyKey: refundKey,
          },
        });
      }
      // The order's copy of the freeze is cleared in the same transaction that
      // decides the case, so an order cannot stay frozen behind a closed case.
      // The refund is recorded on the order too: the cancel guard reads
      // refundStatus, and refundedMinor is what caps a later decision at what is
      // left rather than at the order total.
          // The order's mark is cleared only while it is still this case's. The
          // clear is what lets the order carry a new case, and an unguarded clear
          // would wipe a mark a concurrent open had just taken - the case it belongs
          // to would then exist with nothing holding the order. That interleaving is
          // unreachable today, because a buyer's open requires the order to read
          // unfrozen and case-free, and the decision that clears the mark belongs to
          // a case that is already terminal; it is pinned anyway, because an
          // unreachable path stops being unreachable the moment another one is added.
          // The marker on the row this decision was computed from, recorded on the order
          // as the base for the obligation written below (row 1300). The marker is the
          // order's whole history and the cap is incremental - what THIS decision still
          // owes - so the money that settles against it is the marker less this figure.
          //
          // From this row and not from a second read inside the transaction: a settle
          // landing inside this decision's own provider call is most likely this
          // decision's own refund, and counting it as money that moved BEFORE the
          // decision would make the hand payout pay the decision again on top of it.
          // The row read at the top cannot double-pay that way, and it is the same
          // figure everywhere else.
          const settledAtDecision = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
          const released = await tx.orders.updateMany({
            // Pinned on the order's own mark - orders.openCaseId, which
            // setFundsFrozen writes as this case's id - or on an order that carries
            // no mark at all. The case row has no such field: a guard built from it
            // is empty, and the write it was meant to guard runs by id alone.
            where: orderMarkClearWhere(existing.orderId, input.caseId),
            data: {
              fundsFrozenAt: null,
              openCaseId: null,
              // refundedMinor was written by recordRefundedMinor above, as an
              // increment, so nothing here assigns over it.
              ...(check.refunds && !lostChargeback ? { refundStatus } : {}),
              // A hand refund is the case the queue exists for, so it carries
              // its reason on the order rather than only on the case.
              ...(check.refunds && refundStatus === "manual_pending"
                ? {
                    refundNote: providerError
                      ? `A hand refund was started and has not been finished: ${providerError}`
                      : "A hand refund was started and has not been finished.",
                    // The decision's own amount is what the person has to send, and it is a
                    // person's figure: the amount came from the decision, so the row records that
                    // rather than leaving null to mean both "a person chose this" and "the column
                    // did not exist".
                    refundOwedMinor: check.amountMinor,
                    refundOwedSource: "person",
                    // The marker this obligation is measured from, so the queue and the
                    // settle route can tell money that settled after the decision from
                    // money that settled before it (row 1300).
                    refundSettledBaseMinor: settledAtDecision,
                    // The refunds queue orders by this field ascending, and a
                    // missing one sorts before every date: without a stamp here
                    // a hand refund sits on the queue's first page for as long as
                    // it is open, in front of the rows a person can settle. The
                    // transition is the attempt - it is when someone has to start
                    // paying - and the field means "when the last try was", so the
                    // row ages against the provider retries beside it. The
                    // reconciliation job claims only "pending" rows, so this
                    // cannot make it try to send a cash refund.
                    refundLastAttemptAt: new Date(),
                  }
                : {}),
            },
          });
          if (check.refunds && refundStatus === "manual_pending" && released?.count === 1) {
            // The transition is committed with the case decided; what it owes a
            // person is said after the commit, once.
            leftManualPendingRefund = true;
          }
          // The refund is in the window: committed, not settled. The fold has read
          // `refund_committed` since it was written and nothing has ever appended it, so
          // `moneyState: "refund_pending"` was unreachable in the product - a refund a decision
          // committed reached no money axis at all, and every reader that folds the log said the
          // order was still simply paid. Both window statuses are the same fact about the money
          // (the provider took it and has not paid out, or a person owes it), which is why this
          // is one write and not two.
          //
          // The key is the decision's, the same one the settled event below uses, because this
          // transaction is retried: a key built from the attempt or the clock would append a
          // second commitment for one decision, and the fold would read two promises about money
          // that was promised once.
          // The third arm, and the one this case existed without. A manual answer that needs the
          // provider read first lands the row on `unverified` (above), and its money is reserved on
          // the column by the same call - but neither append admits the status: `refund_committed`
          // means money promised and not moved, which is a claim about a payment route nobody has
          // read, and `refund_settled` means money that left. So the movement reached the column and
          // no event in the log, and every reader that folds the log said the money had not moved.
          //
          // `refund_unverified` is the kind the tree already has for this fact: the sweep enters it
          // on a provider that could not be read, and the fold answers its own money state from it
          // rather than `refund_pending`, which would promise a watch on money nobody is watching.
          // The amount is the column's movement, not the decision's: the reservation is
          // `min(committedMinorRaw, remaining)`, so on a partly settled row the decision states more
          // than the column took, and an event carrying the larger figure would count the same money
          // twice in the fold.
          // A movement of zero appends nothing. On `already_counted` the row already carried this
          // money, so the writer's increment is 0 - and an event saying "reserved 0" is a log entry
          // that says something happened when nothing did, on the one column a reader trusts to
          // answer what moved. The fold reads it as nothing either way; a person reading the log
          // cannot tell that from here, which is why the gate is on the append and not on the fold.
          if (
            check.refunds &&
            !lostChargeback &&
            released?.count === 1 &&
            refundStatus === "unverified" &&
            refundMovementAfterDecision > 0
          ) {
            await recordOrderEventIn(
              tx,
              {
                orderId: existing.orderId,
                kind: "refund_unverified",
                actorType,
                actorId: input.actorId ?? null,
                discriminator: `${caseDecisionRefundEventId(input.caseId, generation)}:unverified`,
                at: now,
                data: { amountMinor: refundMovementAfterDecision },
              },
              {
                // The decision's own writes are above, in this transaction; the append owns none
                // of them.
                where: { id: existing.orderId },
                data: {},
              },
            );
          }
          if (
            check.refunds &&
            !lostChargeback &&
            released?.count === 1 &&
            (refundStatus === "pending" || refundStatus === "manual_pending")
          ) {
            await recordOrderEventIn(
              tx,
              {
                orderId: existing.orderId,
                kind: "refund_committed",
                actorType,
                actorId: input.actorId ?? null,
                discriminator: `${caseDecisionRefundEventId(input.caseId, generation)}:committed`,
                at: now,
                data: {
                  amountMinor: check.amountMinor,
                  caseId: input.caseId,
                  // Which window: the provider has it and has not paid out, or a person owes it.
                  window: refundStatus,
                },
              },
              {
                // The decision's own writes are above, in this transaction; the append owns none
                // of them.
                where: { id: existing.orderId },
                data: {},
              },
            );
          }
          // The obligation this session may have left behind when completion was
          // refused while this case held the money. Drained in the same
          // transaction that clears the mark, so a decided case never leaves a
          // session waiting on it. Only when this decision cleared its own mark:
          // an order that moved to another case is that case's to release, and
          // draining it here would return money another case is holding.
          if (released?.count === 1) {
            const drained = await drainRefundObligation(tx, {
              orderId: existing.orderId,
              caseId: input.caseId,
              now,
            });
            if (drained.outcome === "drained") {
              logger.info(
                `Case ${input.caseId} drained the refund obligation on session ${drained.sessionId}: its remaining orders are cancelled with their refund queued.`,
              );
            }
          }
          // The reversal, in the transaction that wrote "refunded": one commit, so the
          // hold the refund reservation was standing in for stops at the same instant the
          // debit that replaces it is written. The key is this decision's, exactly as the
          // quiet sync below uses it, so the belt outside writes nothing and a retry of
          // this decision answers already-settled instead of writing a second reversal.
          if (check.refunds && refundStatus === "refunded" && released?.count === 1) {
            await syncSellerLedgerInTransaction(existing.orderId, tx, {
              refundEventId: caseDecisionRefundEventId(input.caseId, generation),
            });
            // The refund is a fact in the order's log, not only a column on the order.
            // Every reader that folds the log - the buyer's page, the seller's view,
            // anything reconciling from the events - reads money that moved from a
            // `refund_settled` event, so a decision that wrote the columns and the ledger
            // row and appended nothing left all of them saying that nothing came back.
            //
            // The discriminator is the case and its generation, the same string the ledger
            // key above uses, because this transaction is retried: a key built from the
            // attempt or the clock would append a second refund for the same money on the
            // second attempt, and the fold would add it twice.
            const refundedEvent = await recordOrderEventIn(
              tx,
              {
                orderId: existing.orderId,
                kind: "refund_settled",
                actorType,
                actorId: input.actorId ?? null,
                discriminator: caseDecisionRefundEventId(input.caseId, generation),
                at: now,
                data: {
                  amountMinor: check.amountMinor,
                  // `full` is what separates "the money came back" from "some of it did" in
                  // the fold, and a partial refund that reads as full prints a whole-order
                  // sentence over a partial figure. Read off the running total the write
                  // above left on the order, never assumed from this decision's amount: a
                  // decision covering the remainder of a partly refunded order is the whole
                  // order, and one covering half of an untouched order is not.
                  full:
                    orderTotalMinorOf(order.total) > 0 &&
                    refundedTotalAfterDecision >= orderTotalMinorOf(order.total),
                  caseId: input.caseId,
                  refundKey: check.refunds ? refundKey : null,
                },
              },
              {
                // The columns are this decision's own writes, above, in this transaction.
                // The append owns none of them: it claims the row as the decision left it
                // and writes only the projection and the version the event's seq is taken
                // from.
                where: { id: existing.orderId },
                data: {},
              },
            );
            if (refundedEvent.count !== 1) {
              // A claim that matched nothing is not a quiet success: it would commit the
              // money with no event, which is the defect this append exists to close.
              throw new Error(
                `the refund event for case ${input.caseId} could not be appended to order ${existing.orderId}: the row was not the one this decision wrote, so nothing was committed`,
              );
            }
          }
          if (released?.count !== 1) {
            // The order moved on under this decision: its mark belongs to another
            // case now, so this decision leaves it alone. The case row it wrote is
            // this decision's own, and the money is recorded; what it must not do is
            // clear a mark that is not its.
            logger.warning(
              `Decision on case ${input.caseId} left order ${existing.orderId} marked for another case; the mark was not cleared.`,
            );
          }
          // Row 785. A refund can leave the buyer holding a coupon use they got nothing
          // for: the money came back and the use stayed spent, so a one-use code is gone
          // on an order that ended with the buyer keeping nothing. Released here, in the
          // transaction that decides the case, and only for the refunds that leave them
          // with nothing - see couponUseComesBackOnRefund for why a delivered full refund
          // is not one of them.
          //
          // The delete count is what gives a use back, so a retry of this decision finds
          // nothing to remove and hands back nothing.
          if (
            couponUseComesBackOnRefund({
              outcome: input.outcome,
              caseType: existing.type,
              orderStatus: order.status,
            })
          ) {
            const givenBack = await releaseOrderRedemptions({
              tx,
              orderId: existing.orderId,
              userId: order.userId,
              couponCode: order.couponCode,
            });
            if (givenBack.length > 0) {
              logger.info(
                `Case ${input.caseId} refunded order ${existing.orderId} in full with nothing kept, so ${givenBack.length} coupon use(s) went back to the buyer.`,
              );
            }
          }
          // Row 693, the release half. This is the only path that closes a case,
          // so it is the only place the release can be taken, and it is taken in
          // the transaction that closed the case and cleared the mark.
          const releaseOutcome = await releaseOrderMoneyIfLastCaseClosed({
            tx,
            orderId: existing.orderId,
            caseId: input.caseId,
            now,
          });
          if (releaseOutcome.released) {
            logger.info(
              `Case ${input.caseId} was the last open case on order ${existing.orderId}: released ${releaseOutcome.amountMinor} minor units once.`,
            );
          } else if (releaseOutcome.reason === RELEASE_REFUSED_EARNING_UNKNOWN) {
            logger.warning(
              `Order ${existing.orderId} has no recorded fee, so its earning is unknown and nothing was released. The case is closed; a person has to settle the money.`,
            );
          } else if (releaseOutcome.reason === RELEASE_REFUSED_FEE_ABOVE_KEPT) {
            // A different cause and a different sentence: the fee is on the order and
            // is bigger than what it kept, so there is nothing to pay out until someone
            // looks at it. Logged as "no recorded fee" it would send the next reader
            // after a field that is there.
            logger.warning(
              `Order ${existing.orderId} has a platform fee larger than the amount it kept, so its earning is negative and nothing was released. The case is closed; a person has to settle the money.`,
            );
          }
          return { capRefusal: null };
        });
      } catch (error: any) {
        if (isWriteConflict(error) && attempt < 3) {
          // A short backoff, so three attempts do not collide with the same
          // in-flight writer and lose every one of them.
          await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
          continue;
        }
        throw error;
      }
      if (outcome?.capRefusal) {
        await release();
        return {
          ok: false,
          code: 409,
          reason: outcome.capRefusal.reason,
          message: refundedMinorRefusal(outcome.capRefusal),
        };
      }
      const lostBlock = lostRefusal.current;
      if (lostBlock) {
        // The transaction rolled back on the way out of the arm that set this, so the
        // case is untouched and the claim goes back with the refusal.
        await release();
        return {
          ok: false,
          code: 409,
          reason: lostBlock.reason,
          message: lostBlock.message,
        };
      }
      break;
    }
    // Row 693, the release half: the attempt inside the transaction above is the fast
    // path, and it is the only one that sees the state this decision wrote. It cannot
    // see a close another transaction committed at the same moment - each counts the
    // other's case as still open on its own snapshot - so two closes at once would
    // release nothing and hold the seller's money. Asking again here, after the commit,
    // is where both closes are visible. The unset guard makes it a no-op when the
    // transaction already took the release, and a failure cannot fail the decision,
    // which has already committed and been recorded.
    await releaseOrderMoneyAfterCommit({ orderId: existing.orderId, caseId: input.caseId, now });

    // A hand refund is money nobody's job has started yet: the sweep scans
    // "pending" and this row is not that, so without this notice the refund waits
    // on a queue no admin knows to open. The buyer and the seller are told above,
    // by the decision itself; the buyer's sentence says the team has been told,
    // which is only true if the team is told here.
    //
    // Safe to run twice: the claim below is one atomic update that only matches
    // while refundNotifiedAt is null, so exactly one run of exactly one decision
    // can notify. A retry, a replay of the same decision, or anything else that
    // reaches this row finds the stamp set and says nothing. A failure here is
    // logged and never fails the decision, which has already committed.
    if (leftManualPendingRefund) {
      try {
        const claimed = await prisma.orders.updateMany({
          where: manualRefundNoticeClaimWhere(existing.orderId),
          data: { refundNotifiedAt: now },
        });
        if (claimed.count === 1) {
          await notifyAdminRefundNeedsManual({
            db: prisma,
            logger,
            orderId: existing.orderId,
            title: "Cancelled order refund needs manual settling",
            message: `Order ${existing.orderId} was decided with a refund a person has to pay by hand: the decision recorded the amount as owed and no refund was sent to the payment provider. Pay it, then record it against the order with the rail's reference.`,
            tag: "case-decision",
          });
        }
      } catch (notifyError: any) {
        logger.error(
          `Case ${input.caseId}: the decision committed a hand refund on order ${existing.orderId}, but its notifications could not be sent: ${notifyError}`,
        );
      }
    }
  } catch (error: any) {
    if (error?.code === "CASE_MOVED") {
      // This decision lost the case row to a decision or a reopen that landed
      // first. The case is not touched again here, and neither are the order's
      // case fields. What may still need doing is recording money this decision's
      // own provider call moved: the refund key it computed is what decides
      // whether that is already on the ledger.
      //
      // A fresh transaction, because the failed one wrote nothing and a unique
      // violation has to be an answer rather than an abort: the ledger row is
      // written first, so a conflict rolls back before refundedMinor is touched.
      // The two outcomes are both correct - the row is written because the money
      // this decision moved was not recorded yet, or it conflicts because the
      // winner recorded the same key, which means exactly one payment happened.
      let recordedElsewhere: "recorded" | "already_recorded" | "nothing_moved" = "nothing_moved";
      if (check.refunds && refundCommittedByStatus(refundStatus)) {
        try {
          await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            await tx.ledger_entries.create({
              data: {
                orderId: existing.orderId,
                caseId: input.caseId,
                account: "platform",
                entryType: "refund",
                amountMinor: check.amountMinor,
                currency: "EGP",
                direction: LEDGER_DIRECTION.debit,
                reference: providerReference ?? null,
                idempotencyKey: refundKey,
              },
            });
            const recorded = await recordRefundedMinor({
              tx,
              orderId: existing.orderId,
              amountMinor: check.amountMinor,
              orderTotalMinor: orderTotalMinorOf(order.total),
              moneyMoved: true,
              // The marker's question, asked the same way the arm above asks it. `moneySettled`
              // absent follows `moneyMoved`, so leaving it out here made the retry count a pending
              // refund as settled money - the figure every hand payout is priced against - on the
              // one path that had not been told the two questions apart. The fallback is what made
              // the omission silent: it reads correctly on every caller that passes the flag and
              // wrongly on the one that forgets.
              moneySettled: moneySettledByStatus(refundStatus),
              // The same identity as the arm above: this is the retry of the same decision, and a
              // retry that recorded the money without its id would leave the failure arm unable to
              // find it.
              refundId: providerRefundId,
              paymentIntentId: order.paymentIntentId ?? null,
            });
            // The order's log said nothing about the money this recovery had just recorded. The
            // success path appends its event in the transaction that writes the columns; this arm
            // wrote the ledger row, the figure and the status and appended nothing, so every reader
            // that folds the log - the buyer's page, the seller's view, the reconciliation - read
            // the order as not refunded while the ledger and the figure said the money was gone.
            //
            // The shape is the main path's, not a new one: the same kind for the same status, the
            // same fields, and the same discriminator (this case and its generation), so a fold
            // cannot tell this event from the one the winning path would have written. `full` is
            // read off the running total this transaction just wrote, never assumed from this
            // decision's own amount - the same rule the append above follows.
            //
            // Idempotent by construction, which is why it needs no marker of its own: the ledger
            // row above is unique on this decision's refund key, so a replay of this decision
            // conflicts there and rolls back before reaching this append, and the writer refuses a
            // second event under the same key on its own.
            if (recorded.ok) {
              if (recorded.overTotal) {
                // The main path above logs this and writes a case event; the recovery did not, on
                // the one path that exists for when something has already gone wrong. Not a
                // refusal: refusing would leave money that moved unrecorded, which the writer's own
                // contract calls the worse outcome, so the overshoot is recorded and a person is
                // told about it.
                logger.warning(
                  `Order ${existing.orderId} is recorded past its total after case ${input.caseId}'s recovery recorded ${check.amountMinor}: refundedMinor is now ${recorded.refundedTotal}. Money moved, so it is recorded; a person should look.`,
                );
                await tx.case_events.create({
                  data: {
                    caseId: input.caseId,
                    at: now,
                    actorType: "system",
                    actorId: null,
                    kind: "refund_over_total",
                    amountMinor: check.amountMinor,
                    note: refundOverTotalNote({
                      orderId: existing.orderId,
                      subject: "This decision's recovery",
                      committedRawMinor: recorded.committedRawMinor,
                      pastTotalMinor: recorded.pastTotalMinor,
                      orderTotalMinor: orderTotalMinorOf(order.total),
                    }),
                  },
                });
              }
              if (refundStatus === "refunded") {
                const settledOnRecovery = await recordOrderEventIn(
                  tx,
                  {
                    orderId: existing.orderId,
                    kind: "refund_settled",
                    actorType,
                    actorId: input.actorId ?? null,
                    discriminator: caseDecisionRefundEventId(input.caseId, generation),
                    at: now,
                    data: {
                      amountMinor: check.amountMinor,
                      full:
                        orderTotalMinorOf(order.total) > 0 &&
                        recorded.refundedTotal >= orderTotalMinorOf(order.total),
                      caseId: input.caseId,
                      refundKey: check.refunds ? refundKey : null,
                    },
                  },
                  {
                    // The columns are this recovery's own writes, above, in this transaction.
                    where: { id: existing.orderId },
                    data: {},
                  },
                );
                if (settledOnRecovery.count !== 1) {
                  // A claim that matched nothing is not a quiet success: it would commit the money
                  // with no event, which is the defect this append exists to close.
                  throw new Error(
                    `the refund event for case ${input.caseId} could not be appended to order ${existing.orderId} on the recovery path: the row was not the one this recovery wrote, so nothing was committed`,
                  );
                }
              } else if (refundStatus === "pending" || refundStatus === "manual_pending") {
                await recordOrderEventIn(
                  tx,
                  {
                    orderId: existing.orderId,
                    kind: "refund_committed",
                    actorType,
                    actorId: input.actorId ?? null,
                    discriminator: `${caseDecisionRefundEventId(input.caseId, generation)}:committed`,
                    at: now,
                    data: {
                      amountMinor: check.amountMinor,
                      caseId: input.caseId,
                      // Which window: the provider has it and has not paid out, or a person owes it.
                      window: refundStatus,
                    },
                  },
                  {
                    where: { id: existing.orderId },
                    data: {},
                  },
                );
              }
            }
            // The write that moves the money writes the row that says so. Without this the
            // order sat at the committed figure with no status naming it, and every reader -
            // the buyer's page, the admin panel, the sweep - had to infer a refund from a
            // figure. The status is this decision's own outcome, not a guess: the branch runs
            // only for the three statuses that moved money (refunded, manual_settled,
            // pending), so a refund still settling is written "pending" and is never called
            // refunded here. The manual_settled arm is defensive and unreachable in this
            // branch, which is why no case pins it: this block also requires check.refunds,
            // and manual_settled is written only by the lost-chargeback arm of decideCase,
            // where refunds is false.
            //
            // Guarded by refundStatusPromotion, the one function this recovery and the admin
            // clear of an unattributed refund (cases.ts) both write through: REFUND_DECIDED_STATES
            // from @packages/utils/order-status, so a status a case, a dispute or the refund path
            // already owns - or a row where one was written at all - is the winner's and is left
            // alone. The figure is pinned to what this transaction just wrote, so a row that moved
            // underneath is untouched.
            //
            // This path cannot enter manual_pending: refundCommittedByStatus admits only
            // refunded, manual_settled and pending, so the recovery never writes the state the
            // refundNotifiedAt stamp belongs to (it is per entry into manual_pending, and the
            // sibling exit clears it when its own transaction ends one - #1588). There is
            // nothing for the stamp to move here.
            if (
              recorded.ok &&
              orderTotalMinorOf(order.total) > 0 &&
              recorded.refundedTotal >= orderTotalMinorOf(order.total)
            ) {
              // Bound to a variable before the call, and the field named in the data, because
              // both guards that watch this column read the statement: an argument that is a
              // call is an unreadable write to the count guard, and a spread status is a
              // non-write to the one-writer census. The clause and the value still come from
              // refundStatusPromotion, so the rule stays in one place.
              const { where: promotionWhere, data: promotionData } = refundStatusPromotion({
                orderId: existing.orderId,
                refundedTotalMinor: recorded.refundedTotal,
                pending: refundStatus === "pending",
              });
              const promoted = await tx.orders.updateMany({
                where: promotionWhere,
                data: { refundStatus: promotionData.refundStatus },
              });
              if (promoted?.count === 0) {
                // A miss is the winner's answer, not a fault: the row moved under this write,
                // or it already carries a status a case, a dispute or the refund path owns, and
                // that status is the one to keep. Said out loud so a person reading the log can
                // see which writer's word the order stands on.
                logger.info(
                  `Case ${input.caseId}: order ${existing.orderId} recorded the money this decision moved, and kept the refund status the writer that got there first had already named.`,
                );
              }
            }
          });
          recordedElsewhere = "recorded";
        } catch (recordError: any) {
          if (!isDuplicateKey(recordError)) throw recordError;
          recordedElsewhere = "already_recorded";
        }
      }
      // The seller's side of the money this decision moved, on the path that returns early.
      // The success path syncs the ledger after its commit and this branch never reaches it, so
      // the reversal waited for the repair sweep - a window of up to one sweep interval in which
      // the wallet still reads the refunded share as the seller's and a withdrawal request can
      // pass its balance check. The condition is the success path's own, because only a settled
      // refund has a row to write: a hand refund is a reservation the writer refuses on its gate,
      // and a refund still pending at the provider has nothing to reverse. The event id is this
      // decision's, so a replay answers already-settled instead of writing a second reversal, and
      // a decision after a reopen gets one of its own. Quiet, like the success path: the money is
      // recorded and the case is the winner's, so a ledger failure must not change what the admin
      // is told.
      if (check.refunds && refundStatus === "refunded") {
        await syncSellerLedgerQuietly(existing.orderId, logger, {
          refundEventId: caseDecisionRefundEventId(input.caseId, generation),
        });
      }
      await release();
      return {
        ok: false,
        code: 409,
        reason: "decided_elsewhere",
        message:
          recordedElsewhere === "recorded"
            ? "Another decision or a reopen reached this case first, so this one was not applied. The refund it issued was recorded against the case, and the case itself was left as the other writer left it."
            : recordedElsewhere === "already_recorded"
              ? "Another decision or a reopen reached this case first, so this one was not applied. The refund it issued is already on the ledger under the same key, so only one payment happened."
              : "Another decision or a reopen reached this case first, so this one was not applied. Nothing changed and no money moved.",
      };
    }
    // Nothing was written, so the case is still open and the claim is given back.
    // What to say depends on whether money moved: a refunding outcome reaches the
    // provider before this transaction, so its failure can mean a refund exists
    // and only the record is missing. A decision that moves no money was never
    // issued anywhere, and telling an admin a refund was issued there would send
    // them looking for one that does not exist.
    await release();
    // The failure's own text stays on the server. It is Prisma's or the provider's, and it
    // names collections, index names and file paths; cases.ts opens with the rule that an
    // admin gets a sentence they can act on and the log keeps the rest. What the admin needs
    // here is which of the three situations they are in, and that is decided below.
    logger.error(
      `Case ${input.caseId} was decided but not recorded (refunds: ${check.refunds ? String(refundStatus) : "no"}): ${String(error?.message || error)}`,
    );
    return {
      ok: false,
      code: 409,
      reason: "decision_not_recorded",
      // Three answers, not two. A cash decision reaches no provider, so a failure
      // to record it has paid nothing out and there is nothing to check at one:
      // retrying records the decision, and the payout happens when an admin
      // settles it.
      message: !check.refunds
        ? `The decision could not be recorded. Nothing changed and no money moved. The case is still open; retrying is safe.`
        : lostChargeback
          ? `The decision could not be recorded. No refund was sent and no money moved: the bank had already returned the payment. The case is still open; retrying is safe.`
          : refundStatus === "manual_pending"
            ? `The decision could not be recorded. No money has been paid out: a cash refund moves when an admin settles it. Retrying records the decision, and the payout is settled by hand afterwards.`
            : `The refund was issued, but the decision could not be recorded. The case is still open. Retrying is safe: the same decision reuses the same refund key, so nothing is refunded twice. Check the provider before paying this out by hand.`,
    };
  }

  // The seller's side of a refund this decision settled. The order was written
  // "refunded" inside the transaction above, and nothing in this module synced the seller
  // ledger for it: the only other sync here is the hand-settlement one above. So the
  // reversal waited for the repair sweep, which runs every thirty minutes, and the wallet
  // read the seller's share as still theirs for up to that long - measured at available
  // 45000 where it should read 27000 - which is a window a withdrawal request would pass
  // the balance check inside.
  //
  // Only a settled refund. A hand refund ("manual_pending") is a reservation and the
  // writer refuses it on its own gate, and a refund still pending at the provider has no
  // row to write. The event id is this decision's, so a retry of the same decision answers
  // already-settled rather than writing a second reversal, and the decision after a reopen
  // gets one of its own.
  if (check.refunds && refundStatus === "refunded") {
    // The key belongs to this decision, not to the case, for the same reason the provider
    // key does: a reopened case is a new decision and must be able to write a second
    // reversal. Without the generation the second reversal is offered under the first one's
    // key, the writer answers already-settled, and the money waits for the sweep - which is
    // the window this block exists to close, reopened in the one shape the code says must
    // work. `generation` is the same value the provider key above is built from.
    await syncSellerLedgerQuietly(existing.orderId, logger, {
      refundEventId: caseDecisionRefundEventId(input.caseId, generation),
    });
  }

  // A case decided with the money kept is a sale that stands: the buyer's claim
  // failed, so the order completes and the seller is paid. Without this the order
  // sits in pending_payment with nothing holding it (row 729). A replacement is
  // not this: a replacement is owed, so neither terminal state says what happened
  // to the order, and it is left exactly as it is.
  if (!check.refunds && input.outcome === "no_refund") {
    await completeTheOrderTheCaseKept({ orderId: existing.orderId, caseId: input.caseId, now });
  }



  // The decision is committed above this line. Four effects follow the commit - the order
  // completion above, this marker, and the two notices below - and none of them may fail the
  // caller: the caller would be told the decision failed while the case, the order and the
  // ledger row already say it happened, and the honest answer to "did it work" is yes. A Redis
  // command past `commandTimeout` (packages/libs/redis:9) throws exactly "Command timed out",
  // which is what this line did to two calls on the running stack.
  //
  // Three of the four are already guarded. The order completion catches into its own
  // `record(...)`, which guards each of its writes. The two notices are best effort in their
  // own functions - each has a try/catch around its `prisma.notifications.create` and logs,
  // deliberately, "so a notice that cannot be written must not turn a recorded decision into
  // an error an admin would retry" (the seller's, above; the buyer's at :152). This marker was
  // the one effect with no guard at all, so the guard sits here, and a reader can see all four
  // accounted for rather than three guarded and one assumed.
  //
  // What is lost when it fails is a breadcrumb, and it is read: the claim compares the round the
  // marker names against the case's current one, so a marker that cannot be written leaves a case
  // whose next decision finds no marker at all - which is admitted, because the row is the authority
  // on whether a decision is in progress. The marker names a round rather than a bare fact, and
  // nothing deletes it on a reopen: it stays until its TTL or until a decision on a later round
  // clears it as spent. The facts remain the case row, the order and the ledger row, all in Mongo,
  // which is why a failed write here is a lost breadcrumb and not a lost decision.
  //
  // The write is conditional on this decision still holding the claim, and it is the same hole as
  // the reopen's delete from the other side. The marker and the claim are one key, so an
  // unconditional write lands "decided" on whatever is there: a decision that outlived its lease -
  // or whose tail runs after a reopen let a second decision take the key - overwrites that
  // decision's token. Its lease then ends by overwrite rather than by its own release, and a third
  // caller's `SET NX` succeeds while the second decision is still running.
  //
  // The compare and the write are one step, `claim.setIfOurs` (`SET_IF_OURS`, cron-lock.ts), for the
  // same reason the reopen's delete is one script: a caller that checks its lease and then writes can
  // be overtaken by its own expiry between the two calls, and the write would then land on a lease a
  // later caller holds - the window this gate exists to close, one round trip narrower. The lease's
  // own token is the thing compared, so a key holding another decision's token is left alone.
  try {
    const marked = await claim.setIfOurs(decidedMarkerFor(round), DECIDED_MARKER_SECONDS * 1000);
    if (!marked) {
      logger.warning(
        `Case ${input.caseId} was decided and recorded, but its claim is no longer this run's, so the decided marker was not written over whatever holds it now. Nothing needs repairing: the case, the order and the ledger row carry the decision.`,
      );
    }
  } catch (markerError: any) {
    logger.error(
      `Case ${input.caseId} was decided and recorded, but the decided marker could not be written: ${markerError?.message || markerError}. Nothing needs repairing: the case, the order and the ledger row carry the decision.`,
    );
  }
  await tellBuyerAboutTheDecision(
    existing,
    input.outcome,
    check.refunds && !lostChargeback ? check.amountMinor : 0,
    refundStatus,
    order.paymentMethod,
  );
  await tellSellerAboutTheDecision(
    existing,
    input.outcome,
    check.refunds && !lostChargeback ? check.amountMinor : 0,
    refundStatus,
    order.orderNumber,
  );
  return {
    ok: true,
    alreadyDecided: false,
    // Nothing was paid, so the amount a screen shows as refunded is zero; what the
    // decision asked for is on the case row and in its event.
    amountMinor: lostChargeback ? 0 : check.amountMinor,
    refundStatus,
    ...(lostChargeback ? { closedWithoutPayout: "chargeback" as const } : {}),
  };
};
