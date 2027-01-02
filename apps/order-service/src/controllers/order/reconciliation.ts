import type { Prisma } from "@prisma/client";
import { Response, NextFunction } from "express";
import { formatEgp } from "@packages/utils/currency";
import { refundStillOwedMinor } from "@packages/utils/order-status";
import prisma from "@packages/libs/prisma";
import { pathParam } from "@packages/middleware/params";
import { isUncommittedAbort, isWriteConflict } from "@packages/utils/write-conflict";
import {
  closeSupersededExpiryWorkItem,
  refundInFullSupersedes,
} from "../../utils/order-expiry-escalation";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { releaseExcessUnits } from "../../utils/stock-reservation";
import { appendRefundSettledIn } from "../../utils/order-refund-record";
import { refundCloseWrite } from "../../utils/refund-close-write";
import { chargebackLossIdsOf, chargebackLossIdsToName, lostChargebackProviderRefusal } from "@packages/utils/reconciliation-chargeback";
import { chargebackDisputeKeyOf, chargebackShareMinorOf, legacyChargebackKeyOf } from "@packages/utils/seller-ledger";
import { orderMoneyOf } from "@packages/utils/order-money";
import { recomputeChargebackLoss } from "../../utils/chargeback-loss-rollup";
import {
  chargebackLossClosedBuyerCopy,
  chargebackRefundReducedBuyerCopy,
} from "../../utils/chargeback-buyer-copy";
import {
  describeShortfalls,
  shortfallsAtClear,
  totalByProduct,
  type OrderLine,
} from "../../utils/reconciliation-stock";
import { completeOrders, CouponCapReachedError, OutOfStockError } from "./shared";
import { stampedOrderStatuses } from "../../utils/reconciliation-statuses";
import {
  disputeStampWhere,
  isCompletionRefusedReconciliation,
  isDisputeReconciliation,
  isPaymentUnconfirmedAtExpiry,
  isProviderUnreachableAtExpiry,
} from "@packages/utils/reconciliation-reason";
import { captureStateAtProvider } from "../../utils/payment-capture";
import {
  chargebackCloseReceipt,
  CHARGEBACK_LOSS_NO_REFUND_NOTE,
  lostChargebackCloseable,
  refundReducibleByOperator,
} from "@packages/utils/reconciliation-chargeback";
import {
  describeRefundReading,
  refundOutcome,
  refundQuestionUnsettled,
} from "../../utils/reconciliation-money";
import { providerRefundWrite } from "../../utils/reconciliation-refund-write";
import { syncSellerLedgerInTransaction } from "../../utils/seller-ledger-write";
import { recordRefundMovementIn, releaseRefundedMinor, sameNumberAsRead } from "../../utils/order-refund-record";
import {
  HOLDING_CASE_STATUSES,
  RESERVATION_HOLDING_REFUND_STATUSES,
} from "../../utils/case-release";
import { tellSellerChargebackClosedOrder } from "../../utils/seller-chargeback-close-notice";
import { recordOrderEvent } from "../../utils/order-events";
import { countOrderCasesWhere } from "../../utils/order-case-rows";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

/**
 * The refusal a clear gives when its compare-and-set matched nothing.
 *
 * The claim is four terms - the id, the status this request read, the reconciliation
 * stamp, and the refund marker pinned to the figure it read - so a miss can mean any
 * of them moved, and only some of them mean the order stopped waiting. A
 * `charge.refunded` landing between the read and the write raises the marker alone and
 * moves no status, no stamp and no committed figure, which is the very race the pinned
 * marker exists to catch: in it the order is still stamped and still waiting for
 * reconciliation. The sentence that named that one outcome - "no longer waiting for
 * reconciliation" - was false in exactly the case the guard was built for.
 *
 * So it names the terms and claims only what a miss proves: nothing was written, and
 * the row has to be read again before anyone acts on it.
 */
const ORDER_CHANGED_DURING_CLEAR =
  "Something on this order moved while you were looking at it: its status, its reconciliation stamp, or the refund it records. Nothing was written. Reload it before acting again.";

/**
 * The refusal a chargeback close gives when one of its compare-and-sets matched nothing.
 *
 * The close's guard has four terms: the id, the status this request read, the reconciliation
 * stamp, and the refund marker pinned to the figure it read. A miss can mean any of them
 * moved, and only some of them mean the order stopped waiting - a `charge.refunded` between
 * the read and the write moves the pinned marker alone and leaves the row stamped and still
 * waiting. So the sentence names the terms and claims only what a miss proves: the order was
 * not changed, the loss was not recorded, and the row has to be read again before anyone acts.
 *
 * It stops at the order on purpose. This route writes one thing before its transaction opens -
 * the provider-confirmed dispute record, upserted at :919 when the provider says the bank kept
 * the money and the record has not caught up - and a compare-and-set miss inside the
 * transaction cannot roll that back. So a sentence saying nothing was written at route scope
 * would describe a state the route did not reach, which is the class of sentence this project
 * keeps having to fix. The pre-write is its own row: state that decides money, written outside
 * the transaction that can still fail, should be transacted or made idempotent on its own cut.
 *
 * The lesson the four terms carry: a refusal's sentence has to be true of every term in the
 * guard, not of the one term that prompted the guard. Naming a single outcome here is how the
 * clear's own refusal came to be false in the case its guard was built for.
 */
const CHARGEBACK_CLOSE_MOVED_ON =
  "This order no longer matches the reconciliation row this close read: its status, its stamp or the refund it records moved since it was read, so nothing on the order was changed - the loss was not recorded, the refund it would have cancelled was left alone and the hand-refund notice was not cleared. Reload the queue before acting again.";

/** The marker a compare-and-set miss raises inside the close's transaction. */
const CHARGEBACK_CLOSE_MOVED_ON_CODE = "CHARGEBACK_CLOSE_MOVED_ON";

class ChargebackCloseMovedOn extends Error {
  readonly code = CHARGEBACK_CLOSE_MOVED_ON_CODE;

  constructor(message: string) {
    super(message);
    this.name = "ChargebackCloseMovedOn";
  }
}

/**
 * Whether an error is that marker. Checked by its code rather than `instanceof`: the class is
 * transpiled, and a second copy of it (a bundle, a test double) would fail an identity check
 * while carrying the same fact.
 */
const isChargebackCloseMovedOn = (error: unknown): boolean =>
  Boolean(error && (error as { code?: unknown }).code === CHARGEBACK_CLOSE_MOVED_ON_CODE);

const logger = createLogger("order-service");

/**
 * The one action that clears a reconciliation stamp (rows 206/215), and the
 * thing that finishes the order it was stamped for.
 *
 * A paid order whose units were already given back is stamped by the webhook and
 * left where it is, and claimableOrderWhere then refuses to complete it. Nothing
 * cleared that stamp, so the order was unclaimable for good and the only record
 * of why was a notification nobody could act on.
 *
 * Clearing the stamp alone would not have been enough: completeOrders has two
 * callers, the COD placement and the webhook, and for a stamped card order the
 * webhook was answered a day ago. Removing the stamp would leave the work to a
 * caller that is not coming, and the lifecycle sweep would eventually read the
 * abandoned order's intent, see it succeeded, and queue a refund under whoever
 * cleared it. So this action completes the order itself, through the same
 * completeOrders the webhook and the COD path use.
 *
 * The units are re-checked first, at the moment of clearing: completion is what
 * takes them, so a clear that cannot be fulfilled is refused rather than left to
 * spend another buyer's hold. If completion then fails, the transaction rolled
 * back, so the order keeps its stamp and nothing is half-done.
 *
 * One case cannot be completed at all: the money has already gone back in full,
 * by a hand refund in the provider or a refund the order records. That order is
 * closed as Cancelled in the same conditional write that clears the stamp, with
 * the refund on its record, and nothing is completed and no money is moved. A
 * partial refund is refused instead: closing it would say the buyer got the whole
 * order back when they did not, and the row stays where a person can see it.
 */
export const clearReconciliation = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    // The route names this function once and carries isAdmin, so the caller is
    // an admin by construction. Enforcing it here as well keeps the handler safe
    // to reuse, and it is `req.user` - the identity the audit row below is filed
    // against - not `req.role`, which is "admin" from whichever token was
    // primary.
    if (req.user?.role !== "admin") {
      return res.status(403).json({ success: false, message: MONEY_REFUSALS.operatorOnlyAction });
    }

    const orderId = pathParam(req, "orderId");
    if (!orderId) {
      return next(new ValidationError("Order ID is required."));
    }
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return next(new NotFoundError("Invalid order ID format."));
    }

    // A person has to say what changed. The reason is free text, so it stays on
    // the order; the audit row keeps only fixed-vocabulary values.
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 5) {
      return sendApiError(
        res,
        400,
        "A reason is required: say what changed, and it will be kept on the order.",
      );
    }

    // The lines live on order_items, not on the order: without this include the
    // read returns no `items`, the shortfall check has nothing to compare and a
    // clear goes through blind - the one failure this action exists to prevent.
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order || order.isDeleted) {
      return next(new NotFoundError("Order not found."));
    }
    if (!order.needsReconciliationAt) {
      return sendApiError(
        res,
        409,
        "This order is not waiting for reconciliation, so there is nothing to clear.",
      );
    }

    // The money decides this, not the stamp. A refund issued by hand in the
    // payment provider writes no status on the order, so the claim below would
    // still match and the order would complete with the buyer already paid back.
    // Required here rather than imported at the top: processRefund builds a
    // Stripe client at module load, and a deployment with no card key must still
    // be able to load this controller. Same pattern as payment-provider.ts.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    // The reading, not the flattened state: it carries why the provider could not answer
    // and, when the money came back in part, how much of it (rows 1190 and 1196). The
    // decision below is the same decision; what changes is that it can name the fact.
    // Typed, like every other require of this module since #1956: the compiler cannot see the
    // shape of an untyped require, so a call written against the wrong one reads as nothing rather
    // than as a type error - the cancel path asked the provider for 300.00 on a 50.00 refund that
    // way. The cast is the same shape those five use, so a reader sees one pattern and not two.
    const { refundReadingAtProvider } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
    const reading = await refundReadingAtProvider({
      id: order.id,
      paymentMethod: order.paymentMethod ?? null,
      paymentIntentId: order.paymentIntentId ?? null,
      total: Number(order.total ?? 0),
    });
    const refund = refundOutcome(order, reading);
    // The two kinds this route hands to the expiry queue, named once: the guard below refuses them
    // and the close's log line asks the same question, so the two answers cannot drift.
    const onTheExpiryQueue =
      isPaymentUnconfirmedAtExpiry(order) || isProviderUnreachableAtExpiry(order);

    if (refund.kind === "refunded_in_full") {
      // Row 462: the money goes on the order's record, in the same write that
      // closes it. Before this the clear said the refund in prose only - a
      // refundNote and an audit row - and every figure that sums refundedMinor
      // missed a refund that had really happened. The write is a compare-and-set
      // on the amount the order records now, so a refund a webhook wrote in
      // between wins and this caller is told to reload instead of overwriting it.
      const recordedMinor = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
      const money = providerRefundWrite({
        recordedMinor,
        // The provider has paid at least this order's total back, which is what
        // "refunded in full" means here; an order that already records more keeps
        // its own figure.
        refundedMinor: Math.max(recordedMinor, Math.round(Number(refund.totalMinor ?? 0))),
        // The provider has confirmed the money is back, so the settled marker ends at
        // the figure this write records. Without it a row that already carried a lower
        // marker keeps it, and the column revenue subtracts understates what went back.
        currentSettledMinor: order.refundSettledMinor ?? null,
        statusBefore: order.refundStatus ?? null,
        // The refunds this reading says moved. They go on the order's settled list, so a
        // refund the provider fails afterwards can take its money back off instead of
        // staying counted as settled for ever.
        // Narrowed, because `refundIds` lives only on the arms that name refunds: read straight
        // off the union it is `undefined` on a failed or unread answer, and the settled list would
        // record "no ids" where the truth is "this answer cannot name one".
        // The `[]` arm is believed unreachable today, and it is unobservable where it could be
        // measured: `refundOutcome` answers `refused` for a failed or unread reading, so neither
        // this write nor the append below runs on an arm that carries no ids, and every arm that
        // does reach the write names them. At the writer an empty list is not written as an empty
        // push either - `providerRefundWrite` omits `refundSettledIds` when it has none, measured
        // against its own case - so `[]` and `undefined` reach the same row. It stays because `in`
        // covers a future arm that carries ids without a second edit, and because the alternative,
        // a state check, would silently drop them.
        refundIds: "refundIds" in reading ? reading.refundIds : [],
        // What the row already counts, so a replayed clear pushes no duplicate. This route
        // must still MATCH a row that already carries one of these ids: refusing it is what
        // made the clear answer "reload" for ever on a queued row the charge.refunded
        // allocation had already recorded.
        currentSettledIds: (order as any).refundSettledIds ?? [],
        // What the row already reported failed, decided in code by the writer: an id the
        // provider failed must never be counted, and that refusal cannot be a where clause
        // against a document whose list field is absent.
        refundFailedIds: Array.isArray((order as any).refundFailedIds) ? (order as any).refundFailedIds : [],
      });
      if ("refused" in money) {
        // A refund this write would count was already reported failed by the provider.
        // Nothing was written; the caller reloads and reads the state that refusal names.
        return sendApiError(
          res,
          409,
          "This order's refund changed while you were looking at it, so nothing was written. Reload the queue.",
        );
      }
      // The order can never be completed: the buyer has the money back in full.
      // Refusing the clear would keep the row here for good, and clearing the
      // stamp alone would hand the order back to the lifecycle sweeps, which
      // would cancel it and queue a refund that already exists. So the clear
      // states the outcome in the same write it clears with: Cancelled, stamp
      // off, the refund on the order's own record. A replay of the webhook then
      // finds no order of the session in [pending_payment, abandoned] and
      // acknowledges it as a duplicate instead of stamping it again.
      // Row 1193. The order and the queue row it supersedes are one commit: the order's own write
      // answers the money question, and the close is the record that the queue's row was answered
      // by it. Two writes would leave a decided fact behind an undecided row whenever the second
      // one failed, which is the defect row 1224 fixed in the other direction, one write later.
      // Whether the queue row went with the order. A false here is not a failure: the row was
      // already decided by a person a moment earlier, or this order had none. It is logged after
      // the commit rather than inside the transaction, because a warning written inside one can be
      // emitted for a write that then aborts.
      let closedQueueRow = true;
      const closed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const result = await recordOrderEvent(
          tx,
          {
            orderId: order.id,
            kind: "order_closed",
            actorType: "admin",
            actorId: req.user.id,
            discriminator: `close:${order.status}`,
            position: "rowVersion",
            data: { reason: reason.slice(0, 500) },
          },
          {
          where: {
            id: order.id,
            status: order.status,
            needsReconciliationAt: { not: null },
            ...(money.where ? { AND: [money.where] } : {}),
            // The marker is pinned to the value this request read, and that read happened before
            // the provider was asked and before this transaction opened. A charge.refunded landing
            // in that window raises the marker alone: it moves no status, no stamp and no committed
            // figure, so every other term here still matches, the increment below lands on a marker
            // that has already moved, and the result overshoots the figure this write records - for
            // good, because nothing lowers that column. Pinned, that race makes the write match
            // nothing and the clear refuses instead of writing a number that is too high.
            ...sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null),
          },
          data: {
            status: "Cancelled",
            needsReconciliationAt: null,
            reconciliationClearedAt: new Date(),
            reconciliationClearedBy: req.user.id,
            reconciliationClearedReason: reason.slice(0, 500),
            refundNote: `${refund.note} Closed as Cancelled without completion: ${reason}`.slice(
              0,
              500,
            ),
            ...money.data,
          },
        });
        if (result.count !== 1) return result;
        // The order's log hears about this money in the same transaction that records it. The clear
        // moves `refundedMinor` from a provider reading and, before this, appended nothing, so the
        // row carried a settled figure with no `refund_settled` event behind it. The append carries
        // the increment, not the figure the row now holds, so the log's sum is the column's figure
        // rather than a second copy of it - and the refund ids, because one refund is one fact and a
        // second refund on this order must append as its own.
        await appendRefundSettledIn(tx, {
          orderId: order.id,
          markerBeforeMinor: Number(order.refundSettledMinor ?? 0),
          markerAfterMinor: (money.data as any).refundSettledMinor ?? order.refundSettledMinor ?? 0,
          totalMinor: Number(refund.totalMinor ?? 0),
          // Narrowed, because `refundIds` lives only on the arms that name refunds: read straight
        // off the union it is `undefined` on a failed or unread answer, and the settled list would
        // record "no ids" where the truth is "this answer cannot name one".
        refundIds: "refundIds" in reading ? reading.refundIds : [],
        });
        closedQueueRow = await closeSupersededExpiryWorkItem(
          tx,
          order.id,
          new Date(),
          refundInFullSupersedes(refund.note),
        );
        // The seller's side of the refund this write records. It belongs in this transaction
        // because the refund and the reversal are one fact: a reversal that survives a rolled-back
        // order write would debit a seller for a refund the record does not show, and an order
        // closed as refunded with no reversal is a wallet that still holds money the buyer has
        // back. The writer derives the amount from the order's own figures and keys it on the
        // movement, so a retry - or the same refund reaching the ledger from another path - writes
        // nothing twice.
        await syncSellerLedgerInTransaction(order.id, tx, {
          refundEventId: "reconciliation-refunded-in-full",
        });
        await writeAuditLog({
          actorType: "admin",
          actorId: req.user.id,
          shopId: order.shopId,
          action: "order.reconciliation_closed_refunded",
          targetType: "order",
          targetId: order.id,
          metadata: {
            status: "Cancelled",
            completed: false,
            // The order's own field, not only this row's metadata: row 462 is that
            // the metadata was the only structured record of the amount.
            refundedMinor: money.data.refundedMinor ?? recordedMinor,
            totalMinor: refund.totalMinor,
            refundRecordedOnTheOrder: money.recordsMoney,
            providerState: reading.state,
          },
          requestId: req.requestId ?? null,
        }, tx, { throwOnFailure: true });
        return result;
      });
      if (closed.count !== 1) {
        return sendApiError(res, 409, ORDER_CHANGED_DURING_CLEAR);
      }
      if (!closedQueueRow && onTheExpiryQueue) {
        // Gated on the expiry kinds, because on every other kind there is no expiry row to close
        // and a false here means the order was never on that queue. Under the gate it means one of
        // three states, and only the first is a race: a person decided the row a moment earlier;
        // the sweep stamped the order without writing its row; or the row was already decided and
        // the order kept its stamp, which needs no race at all. The decide route writes the row and
        // nothing else - the order it reads is for the audit row - so a decided row can sit behind
        // a still-stamped order until the money comes back in full, and the late-payment close
        // leaves the same shape from the other side: a decided row behind a stamped order.
        logger.warning(
          `Reconciliation clear for order ${order.id}: the order was closed as refunded, but no undecided expiry queue row was closed with it - the row was already decided, or the order had none.`,
        );
      }
      logger.info(
        `Reconciliation closed as refunded for order ${order.id} by admin ${req.user.id}: ${refund.note} (provider ${describeRefundReading(reading)})`,
      );
      return res.status(200).json({
        success: true,
        message:
          "The money had already gone back in full, so the order was closed as Cancelled with the refund on its record. Nothing was completed and no money was moved.",
        order: { id: order.id, status: "Cancelled" },
      });
    }

    // Row 1191. The refund question and the capture question are both about this order's
    // money, and the order they are asked in decides what an operator is told. A full refund
    // closes the row above. A refusal that answers the refund question - money back in part,
    // money in flight, a status this check cannot read - settles the row and keeps its place,
    // because asking capture cannot change it. What must not run first is a refusal that
    // answers nothing: "the refund question could not be put" used to stand in front of the
    // capture question, so on a completion-refused row the two sentences the capture guard
    // exists to say never reached the operator. And "the payment was never taken" answers the
    // refund question too, because nothing was taken that could have been returned, so it
    // has to speak before a refusal that only says a question was open.
    const completionRefused = isCompletionRefusedReconciliation(order);
    const refundUnsettled = refundQuestionUnsettled(refund);

    // A row stamped by a decision that could not establish the money asks the provider one
    // question before anything is completed, released or claimed: was it actually taken? The
    // case recorded its refusal without that answer - it may have refused because the provider
    // was unreadable, because the card was declined, or because the rail has no capture check
    // at all - so the action a person takes here must not turn any of those into a sale. The
    // arms say what the case's own arm said, so the queue and the case agree about the same row.
    //
    // Row 1193's two expiry kinds are refused above, before this question, and the reason is
    // worth keeping here. The sweep stamps a `pending_payment` order - on the stamped-order
    // list - without establishing anything about the money, and this queue's action completes
    // the order as Paid. But no caller can complete a stamped order except this clear: the
    // shared claim adds `unset("needsReconciliationAt")` for every caller that does not ask for
    // a stamped row, and this route is the only one that asks. So a payment that succeeds after
    // expiry is claimed against nothing, logged as already handled, marked processed and never
    // retried, while the money stays at the provider and the order stays stamped. That is why
    // the expiry queue owns these rows, and why this route refuses them whatever the capture
    // answer says: asking first made the capture answer decide something it does not decide, and
    // left a completion arm on an expiry row that no screen can reach.
    //
    // What remains here is scoped to the one kind whose refusal was recorded as a sentence.
    // Every other stamped row - stock released, a lost claim, a dispute - completes exactly as
    // it did before and never asks for a capture state, because those stamps are written about
    // money the platform is already known to hold, and a guard on all of them would refuse rows
    // that are the queue's whole purpose.
    if (onTheExpiryQueue) {
      logger.warning(
        `Reconciliation clear refused for order ${order.id}: it was stamped ${order.reconciliationKind ?? "at expiry"}, which is decided on the expiry queue.`,
      );
      return sendApiError(
        res,
        409,
        "This order's payment was still open, or could not be read, when the checkout window ended, so it is decided on the expiry queue and not here. Nothing was changed and the reconciliation stamp is still on it.",
      );
    }

    if (completionRefused && !(refund.kind === "refused" && !refundUnsettled)) {
      const capture = await captureStateAtProvider({
        id: order.id,
        paymentMethod: order.paymentMethod ?? null,
        paymentIntentId: order.paymentIntentId ?? null,
      });
      // Exhaustive for the same reason as the two decisions above: what follows records a sale,
      // and a state nobody classified must not reach it by falling off the end of a chain.
      switch (capture) {
        case "not-captured": {
        // Speaks first, and speaks for both questions: a payment that was never taken has
        // nothing to return, so this answer settles the refund question as well.
        logger.warning(
          `Reconciliation clear refused for order ${order.id}: the provider does not report its intent as succeeded, so there is no sale to stand and nothing that could have been refunded.`,
        );
        return sendApiError(
          res,
          409,
          "The order's payment was never taken: the provider does not report its intent as succeeded, so there is no sale to stand and nothing was taken that could have been refunded. Nothing was changed and the reconciliation stamp is still on it.",
        );
      }
        case "no-intent": {
        // The order never carried an intent, so the provider was not asked and nothing was
        // answered. It is not the "not-captured" arm: that sentence reports what the provider
        // said about an intent, and this row has none (row 1301).
        logger.warning(
          `Reconciliation clear refused for order ${order.id}: the order carries no payment intent, so no provider was asked whether its money was taken.`,
        );
        return sendApiError(
          res,
          409,
          "This order carries no payment intent, so no provider was asked whether its money was taken and there is no sale to stand. Nothing was changed and the reconciliation stamp is still on it.",
        );
      }
        case "unknown":
        case "not-supported": {
        // The capture question is open. When the refund question is open too, one refusal
        // names both: two refusals in a row show an operator one at a time and let them
        // believe that settling the first would move the row.
        const captureSentence =
          capture === "unknown"
            ? "The provider could not be read, so whether this order's money was taken is unknown."
            : "The capture check is not implemented for this order's payment rail (Paymob), so whether the money was taken cannot be asked.";
        logger.warning(
          `Reconciliation clear refused for order ${order.id}: ${
            capture === "unknown"
              ? "the provider could not be read, so whether the money was taken is unknown"
              : `the capture check is not implemented for ${order.paymentMethod ?? "this payment rail"}`
          }${refundUnsettled ? "; the refund question is open too" : ""}.`,
        );
        return sendApiError(
          res,
          409,
          refundUnsettled && refund.kind === "refused"
            ? `${refund.completionRefusal} ${captureSentence} Both questions are open, so the clear is refused on either one. Nothing was changed and the reconciliation stamp is still on it.`
            : `${captureSentence} A sale is not recorded without an answer. Nothing was changed and the reconciliation stamp is still on it.`,
        );
      }
        // The capture question was answered: the money was taken, or no provider holds it. The
        // sale can stand - unless the refund question is still open, which the refusal below
        // states.
        case "captured":
        case "not-applicable":
          break;
        default: {
          // A state this file does not know is a decision, not a fall-through: the clear below
          // records a sale.
          const unhandled: never = capture;
          throw new Error(`unhandled capture state in a reconciliation clear: ${String(unhandled)}`);
        }
      }
    }

    if (refund.kind === "refused") {
      logger.warning(
        `Reconciliation clear refused for order ${order.id}: ${refund.reason}${refund.cause ? ` (${refund.cause})` : ""} (refundStatus ${order.refundStatus ?? "none"}, refundedMinor ${order.refundedMinor ?? 0}, total ${order.total ?? "none"}, provider ${describeRefundReading(reading)}).`,
      );
      return sendApiError(
        res,
        409,
        `${refund.completionRefusal} Nothing was changed and the reconciliation stamp is still on it.`,
      );
    }

    const lines: Array<OrderLine> = order.items ?? [];
    // An order with no lines passes every stock check and then completes with
    // nothing taken, which would make the response's "its stock was taken from
    // what is available now" false. Refuse instead: there is nothing to check.
    if (lines.length === 0) {
      return sendApiError(
        res,
        409,
        "This order has no items recorded, so there is no stock to take for it. The reconciliation stamp is still on it.",
      );
    }
    // The rows themselves, not only their totals: a surplus is released from the
    // row that holds it, and a release needs the row's id.
    const heldRows: Array<{ id: string; productId: string; quantity: number }> =
      order.sessionId
        ? await prisma.stock_reservations.findMany({
            where: { sessionId: order.sessionId, state: "held" },
            select: { id: true, productId: true, quantity: true },
          })
        : [];
    const held = new Map<string, number>();
    for (const row of heldRows) {
      held.set(row.productId, (held.get(row.productId) ?? 0) + row.quantity);
    }
    const productIds = [...totalByProduct(lines).keys()];
    const products = productIds.length
      ? await prisma.products.findMany({
          where: { id: { in: productIds } },
          select: { id: true, stock: true },
        })
      : [];
    const available = new Map<string, number>(
      products.map((product: any) => [product.id, Number(product.stock ?? 0)]),
    );

    // held === needed passes here; held > needed does not. The completion below
    // converts the session's whole held row (commitReservation), so a hold larger
    // than the order needs would move the excess out of reservedStock and into
    // totalSales for units this order does not contain, while the response says
    // the units came from available stock. No sequence reaches that shape today:
    // a held row is written from the cart that becomes the order, a stranded order
    // has held 0 because the sweep released it, and a partial hold is refused here.
    // It is refused rather than completed anyway, because the two readers disagree
    // about who owns the excess and the note on commitReservation says why neither
    // of the obvious repairs is right: the excess has to be released by a person.
    const short = shortfallsAtClear(lines, held, available);
    if (short.length > 0) {
      logger.warning(
        `Reconciliation clear refused for order ${order.id} (session ${order.sessionId ?? "none"}): ${describeShortfalls(short)}`,
      );
      const surplus = short.filter((item) => item.kind === "surplus");
      const missing = short.filter((item) => item.kind === "short");
      if (surplus.length > 0) {
        // The refusal used to say "release the surplus hold" and no route could:
        // releaseReservation gives back a whole row, so using it here would take
        // the order's own units with the excess. The excess is released here
        // instead - held minus needed, never the need - and the row keeps the
        // hold the order needs, so the clear that follows converts exactly what
        // the order contains.
        const releasedExcess: string[] = [];
        const stuckExcess: string[] = [];
        const unplacedExcess: string[] = [];
        const stuckProducts = new Set<string>();
        for (const item of surplus) {
          let excess = item.held - item.needed;
          const rows = heldRows.filter((row) => row.productId === item.productId);
          for (const row of rows) {
            if (excess <= 0) break;
            const take = Math.min(excess, row.quantity);
            const outcome = await releaseExcessUnits({
              rowId: row.id,
              productId: item.productId,
              quantity: take,
              reason: `reconciliation clear of order ${order.id}: the session held ${item.held} for an order of ${item.needed}`,
            });
            if (outcome.released) {
              excess -= take;
              releasedExcess.push(`${take} of ${item.productId}`);
              continue;
            }
            if (outcome.stuck) {
              // The counter could not cover this take. A later row's smaller take
              // may still fit under it, so carry on instead of ending the attempt
              // here, and name the reconcile below with whatever is left.
              stuckProducts.add(item.productId);
              continue;
            }
            // The row moved under us: it holds less than was read, so take the
            // rest from the next row for this product rather than stopping with
            // an excess nobody is told about.
          }
          if (excess > 0) {
            // The whole remaining excess, not the take that failed: an operator
            // reading "5 of p1" when 7 were surplus would think two units had
            // been handled somewhere.
            const line = `${excess} of ${item.productId}`;
            if (stuckProducts.has(item.productId)) stuckExcess.push(line);
            else unplacedExcess.push(line);
          }
        }
        return sendApiError(
          res,
          409,
          `This order's checkout holds more units than the order needs: ${describeShortfalls(surplus)}.` +
            (missing.length > 0 ? ` It is also short of ${describeShortfalls(missing)}.` : "") +
            " Completing it would record units the order does not contain as sold, so the order was not completed and the reconciliation stamp is still on it." +
            (releasedExcess.length > 0
              ? ` The surplus was released (${releasedExcess.join(", ")} unit(s)) and the hold now covers the order, so clear it again to complete it.`
              : "") +
            (stuckExcess.length > 0
              ? ` The surplus could not be released (${stuckExcess.join(", ")} unit(s)): the reserved-stock counter does not cover it, so the reserved stock reconcile has to run first.`
              : "") +
            (unplacedExcess.length > 0
              ? ` ${unplacedExcess.join(", ")} unit(s) are still surplus because the hold changed while it was being cleared, so clear it again to re-read it.`
              : ""),
        );
      }
      return sendApiError(
        res,
        409,
        `The units this order needs are still not there: ${describeShortfalls(missing)}. Restock or re-source them, then clear it.`,
      );
    }

    // Completion needs the buyer's id: it is what the cart cleanup and the
    // coupon redemption are filed against. A row without one would throw out of
    // findUnique as a 500, so it is refused here with the stamp left alone.
    if (!order.userId) {
      return sendApiError(
        res,
        409,
        "This order has no buyer recorded, so it cannot be completed here. The reconciliation stamp is still on it.",
      );
    }

    const buyer = await prisma.users.findUnique({
      where: { id: order.userId },
      select: { id: true, name: true, email: true },
    });
    if (!buyer) {
      return sendApiError(
        res,
        409,
        "The buyer's account is gone, so this order cannot be completed here. Nothing was changed and the stamp is still on it.",
      );
    }

    // One atomic claim, in completeOrders' own transaction: the status it may
    // complete from, the stock taken, and the stamp cleared as part of the same
    // write. A failure there rolls the whole thing back, so the order is never
    // left cleared and incomplete - which would be worse than stamped, because
    // the sweep would find it abandoned with a live intent and refund it.
    let completed: Array<any> = [];
    try {
      completed = await completeOrders(
        [order],
        buyer,
        {
          status: "Paid",
          ...(order.paymentIntentId ? { paymentIntentId: order.paymentIntentId } : {}),
          // Only what the order recorded; an unrecorded rail is not a card.
          ...(order.paymentMethod ? { paymentMethod: order.paymentMethod } : {}),
          // Cleared in the same update that claims the order. Null, not absent:
          // claimableOrderWhere accepts both, and this keeps the order's own
          // record of what happened readable.
          needsReconciliationAt: null,
          reconciliationClearedAt: new Date(),
          reconciliationClearedBy: req.user.id,
          reconciliationClearedReason: reason.slice(0, 500),
        },
        // A stamped order is abandoned or still pending_payment, and both are
        // this action's to complete. The list is the writer's own, so a status
        // the webhook starts stamping cannot go silently unclearable.
        stampedOrderStatuses(),
        // Stock only: the response tells the admin the units came from what is
        // available now, so this caller does not get the reservedStock fallback.
        { claimStampedOrder: true, stockOnly: true },
      );
    } catch (error) {
      if (error instanceof OutOfStockError) {
        logger.warning(
          `Reconciliation clear refused for order ${order.id}: completion ran out of stock for ${error.productId ?? "a product"} between the check and the claim. Nothing was changed.`,
        );
        return sendApiError(
          res,
          409,
          "The order could not be completed: its units ran out between the check and the completion. Nothing was changed and the reconciliation stamp is still on it.",
        );
      }
      if (error instanceof CouponCapReachedError) {
        logger.warning(
          `Reconciliation clear refused for order ${order.id}: coupon ${error.couponCode} can no longer be applied (${error.reason}). Nothing was changed.`,
        );
        return sendApiError(
          res,
          409,
          "The order could not be completed: its coupon can no longer be applied. Nothing was changed and the reconciliation stamp is still on it.",
        );
      }
      throw error;
    }

    if (completed.length === 0) {
      // The claim matched nothing: the order moved on (completed, cancelled or
      // refunded by someone else) between the read and here. Nothing was
      // written, so the stamp - if the row still exists - is untouched.
      return sendApiError(
        res,
        409,
        "This order is no longer waiting to be completed: it may already have been completed, cancelled or refunded. Nothing was changed. Reload it before acting again.",
      );
    }

    await writeAuditLog({
      actorType: "admin",
      actorId: req.user.id,
      shopId: order.shopId,
      action: "order.reconciliation_cleared",
      targetType: "order",
      targetId: order.id,
      metadata: { status: "Paid", completed: true },
      requestId: req.requestId ?? null,
    });

    logger.info(
      `Reconciliation cleared and order ${order.id} completed by admin ${req.user.id}: ${reason.slice(0, 200)}`,
    );

    return res.status(200).json({
      success: true,
      message:
        "Order completed. Its stock was taken from what is available now, and it no longer carries the reconciliation stamp.",
      order: { id: order.id, status: "Paid" },
    });
  } catch (error) {
    return next(error);
  }
};

// What the bank took, as the person closing the row read it.
//
// The figure is required rather than derived. The order's total is what the buyer
// was charged and a chargeback can be for part of it, so filling the total in
// would invent an amount on exactly the rows where the two differ. The provider's
// figure is the one the operator has in front of them, and it is kept on the order
// and in the audit row as they entered it. A string of digits is accepted as well
// as a number because that is what a form posts.
const chargebackAmountMinorOf = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
};

/**
 * The way out for a chargeback the shop lost (row 977, #998).
 *
 * The dispute handler stamps every order of a disputed payment and clears the
 * stamp only on a win, which is right: on a loss the money is gone and the order
 * stays held. What was missing was the other end. The only clear action either
 * completes the order from pending_payment/abandoned - a lost chargeback's order
 * is Paid - or closes it as Cancelled with a refund on its record, which would
 * say the buyer got the whole order back when what happened is that the bank took
 * the money. Both refuse, so the row sat in the queue for good: visible, and
 * closable by nothing.
 *
 * This action is the third outcome, and it is deliberately narrow:
 *
 *   - it only touches a stamp a chargeback wrote, by reason, so the
 *     paid-without-stock stamp keeps the decision it was made for;
 *   - it only touches a Paid order, because the two statuses the ordinary clear
 *     completes are that action's rows;
 *   - it records what the bank took and who said so, and it writes no status, no
 *     stock, no refunded amount and no refund state. The order shipped or it did
 *     not; the units were taken when it was paid; and the money did not go back to
 *     the buyer, so writing it into refundedMinor would put a refund on the record
 *     that no buyer received and every refund total would count it.
 *
 * It asks the provider in one state and no other: a row whose refund is still
 * marked pending, where whether that money is still moving decides whether the loss
 * is the whole story (row 1102). A refund nothing is live behind is abandoned here
 * and the row says so; the seller's debit is the ledger's own chargeback entry,
 * written in the same commit, because a row that never carried "disputed" had
 * nothing write it. This action still moves no money.
 */
export const closeLostChargeback = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ success: false, message: MONEY_REFUSALS.operatorOnlyAction });
    }

    const orderId = pathParam(req, "orderId");
    if (!orderId) {
      return next(new ValidationError("Order ID is required."));
    }
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return next(new NotFoundError("Invalid order ID format."));
    }

    // Same rule as the clear: a person has to say what changed, and the sentence
    // is kept on the order rather than only in a log.
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 5) {
      return sendApiError(
        res,
        400,
        "A reason is required: say what the bank decided and what you checked, and it will be kept on the order.",
      );
    }

    const amountMinor = chargebackAmountMinorOf(req.body?.amountMinor);
    if (amountMinor === null || amountMinor <= 0) {
      return sendApiError(
        res,
        400,
        "The amount the bank took is required, in minor units (piastres), as a whole number above zero. Read it from the dispute in the payment provider.",
      );
    }

    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    if (!order || order.isDeleted) {
      return next(new NotFoundError("Order not found."));
    }
    if (!order.needsReconciliationAt) {
      return sendApiError(
        res,
        409,
        "This order is not waiting for reconciliation, so there is nothing to clear.",
      );
    }
    // The same question the queue screen asks before it offers this control, from
    // one definition: the stamp is a chargeback's, the order is Paid, and no refund
    // is recorded or on its way, so the loss is the whole story.
    const closeable = lostChargebackCloseable(order);
    // The one refusal this route answers instead of repeating. Whether a pending
    // refund is still live is at the provider, and the two answers need opposite
    // things, so the question is asked here rather than left to a sentence that can
    // never change (row 1102).
    let abandonedRefund: { status: string; owedMinor: number } | null = null;
    if (!closeable.ok && closeable.needsProviderCheck) {
      // Required here rather than imported at the top: processRefund builds a Stripe
      // client at module load, and a deployment with no card key must still be able
      // to load this controller. Same pattern as the clear above.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { refundStateAtProvider } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
      const providerState = await refundStateAtProvider({
        id: order.id,
        paymentMethod: order.paymentMethod ?? null,
        paymentIntentId: order.paymentIntentId ?? null,
        total: Number(order.total ?? 0),
      });
      // The three refusals come from the shared module, because the case route records this same
      // loss and has to refuse the same three states in the same words (case-decision.ts, the
      // lost-chargeback arm). One situation, one vocabulary.
      const providerRefusal = lostChargebackProviderRefusal(providerState);
      if (providerRefusal) return sendApiError(res, 409, providerRefusal);
      // "none": nothing is live and nothing was ever paid. The refund is not owed -
      // the bank already returned the buyer's money - so the queued one is cancelled
      // here rather than left asking a person to send it.
      abandonedRefund = {
        status: String(order.refundStatus ?? "").trim(),
        // What was still owed when the row was queued, less what has gone back
        // since: the same figure the settle route pays, so the amount this close
        // says it cancelled is the amount a person would otherwise have sent. The
        // raw column is a cap frozen at queue time and would report money already
        // refunded as a refund this close abandoned.
        owedMinor: refundStillOwedMinor(order),
      };
    } else if (!closeable.ok && closeable.besideRefund !== true) {
      // The beside-refund answer is a refusal only of the ordinary write: its own arm below records
      // the loss without touching the refund, so it must not be answered here.
      return sendApiError(res, 409, closeable.reason);
    }

    // Row 1281: a loss is a fact about a dispute the bank has decided, and nothing on
    // the order says whether it has. The stamp means "a dispute touched this payment",
    // so without this the close records what the bank took on a dispute that is still
    // open, writes off money the bank may hand back, and the seller's card stops
    // counting it as at risk.
    //
    // The record is asked first, because it is what the dispute handler wrote and it
    // needs no network. When it does not say the dispute was lost, the provider is
    // asked: a lost dispute whose closed event never arrived is the one case where the
    // record is behind the truth, and refusing on the record alone would leave that
    // row closable by nothing.
    const disputeId: string | null = String(order.chargebackDisputeId ?? "").trim() || null;
    // Whether the record is behind the provider on this close: set below, written inside the
    // transaction with the loss. A row recorded as lost over an order whose loss was never written
    // is a record every later read prices, and the person who tried to close it was told it failed.
    let recordDisputeLoss = false;
    // What the close ends up recording, read back from the row inside the transaction. The request's
    // figure is not a fallback: an order that recorded no loss answers zero here, and saying 340.00
    // because that is what the caller sent is the defect this variable exists to close.
    let recordedLossMinor = 0;
    // Why the row records no loss, when it records none. Set inside the transaction from the writer's
    // own report, because the sentence outside it must not guess at a state the writer decided.
    let nothingRecordedBecause: "never-collected" | "earning-already-gone" | "fee-never-recorded" | null = null;
    if (disputeId) {
      const recorded = await prisma.chargeback_disputes.findFirst({
        where: { orderId: order.id, disputeId },
        select: { state: true },
      });
      if (recorded?.state !== "lost") {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { disputeStateAtProvider } = require("../../utils/processRefund") as typeof import("../../utils/processRefund");
        const atProvider = await disputeStateAtProvider(disputeId);
        if (atProvider === "open") {
          return sendApiError(
            res,
            409,
            `The bank has not decided this dispute yet: ${disputeId} is still open at the payment provider, so there is no loss to record. Recording one now would write off money the bank may hand back. Nothing was changed. Record it once the dispute closes and the bank has kept the money.`,
          );
        }
        if (atProvider === "won") {
          return sendApiError(
            res,
            409,
            `Dispute ${disputeId} was decided in the shop's favour at the payment provider, so the bank returned the money and there is no loss to record on this order. Nothing was changed.`,
          );
        }
        if (atProvider !== "lost") {
          return sendApiError(
            res,
            409,
            `Whether dispute ${disputeId} was lost could not be established: the payment provider did not answer, or answered with a status that is neither a win nor a loss. Nothing was changed. Check the dispute in the provider and try again.`,
          );
        }
        // The provider says the bank kept the money and the record has not caught up:
        // write the decision down, so the money record and the order agree and a later
        // win has a row to clear.
        // Also no `chargeback_opened` event: this is a person recording what the bank decided,
        // and the open (if the webhook saw one) is already on the log under the dispute's own
        // key. A second open from here would be the same dispute counted twice.
        recordDisputeLoss = true;
      }
    }

    // The settled-refund shape, which is the predicate's third answer: the refund already returned the
    // buyer's money, the stamp names a dispute, and no figure for that dispute is on the order. The
    // dispute handler skips a refunded order's wallet sync, so the roll-up finds no debit under the id
    // it named and leaves the column alone by its own rule - nothing writes this figure today, and the
    // row has no other exit.
    //
    // What it writes: the loss figure, its date and the dispute's id; the stamp cleared; the dispute
    // record marked lost with the same figure. What it does not: `refundStatus`, `refundedMinor` and the
    // settled marker, because the refund is the fact this write exists to keep, and the seller's sync,
    // because the refund's own reversal already took the seller's share of this earning and a debit on
    // top would charge one payment twice.
    if (!closeable.ok && closeable.besideRefund === true) {
      const disputeRecord = await prisma.chargeback_disputes.findFirst({
        where: { orderId: order.id, disputeId: String(disputeId) },
        select: { providerAmountMinor: true },
      });
      const providerAmountMinor = disputeRecord?.providerAmountMinor ?? null;
      if (providerAmountMinor === null || providerAmountMinor === undefined) {
        return sendApiError(
          res,
          409,
          "The payment provider's dispute carries no amount, so there is no stated figure to record beside this refund. A loss this order made up would be a second opinion about money the provider has already answered. Nothing was changed.",
        );
      }
      // The ledger's own apportionment and cap rather than a second derivation: one dispute covers a
      // payment, a payment can carry several orders, and the bank can take more than this order earned -
      // which is the platform's share of it, not this seller's.
      const paymentOrders = await prisma.orders.findMany({
        where: { paymentIntentId: order.paymentIntentId },
        select: { id: true, total: true, isDeleted: true },
      });
      const shareMinor = chargebackShareMinorOf({
        orderId: order.id,
        orderTotal: order.total,
        providerAmountMinor,
        orderChargebackLostMinor: null,
        paymentOrders,
      });
      // What this arm is for: the `refunded` row where the refund already went back to the buyer, no figure
      // was recorded for it, and a dispute is named on the order - so the close records the bank's loss
      // BESIDE a refund that was kept, without touching the refund columns.
      //
      // The cap is the order's earning after its refund, and `sellerEarningMinorOf` is that same number:
      // it is `Math.round(orderMoneyOf(order).sellerEarning * 100)` (seller-ledger.ts:172), so the wrapper
      // and this line cannot disagree, and this reads the pricing function the wrapper reads. On a
      // `refunded` row - the only row this arm is taken on - the earning is the after-refund figure: 72.00
      // on a 500.00 order with a 50.00 fee and a 420.00 refund, measured. A fully refunded order prices at
      // nothing, which is why the arm refuses that row rather than recording a zero: the money the bank
      // took on it is the platform's, and that row is 4,437.
      //
      // The sentence this replaces claimed the opposite: that `sellerEarningMinorOf` nets the refunded
      // figure while this does not. It does net it, both do, and the claim was withdrawn from the
      // description when a mutation showed the swap reds nothing. It had no business surviving here: a
      // withdrawn claim left standing in a comment is the same defect as a declaration that outruns its
      // script, and worse in one way - the description and the code then disagree about the same line.
      const pricedEarning = orderMoneyOf(order as any).sellerEarning;
      const earningMinor = pricedEarning === null ? null : Math.round(pricedEarning * 100);
      if (earningMinor === null || earningMinor <= 0) {
        return sendApiError(
          res,
          409,
          "This order earned the seller nothing, so there is no loss of theirs for this to record: the bank's money came out of a payment this order never paid out on. Nothing was changed.",
        );
      }
      const besideMinor = Math.min(earningMinor, shareMinor === null ? earningMinor : Math.max(0, Math.round(shareMinor)));
      if (besideMinor <= 0) {
        return sendApiError(
          res,
          409,
          "The provider's dispute and this order's earning price this loss at nothing, so there is no figure to record beside the refund. Nothing was changed.",
        );
      }

      const besideNow = new Date();
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        // One compare-and-set, guarded on the row this read: the status it carried, the stamp, and the
        // dispute stamp's own clause - so a clear, a win or a second decision in between matches nothing
        // and the caller is told to reload rather than writing a loss over a decision someone else made.
        //
        // Its own name rather than the `closed` the ordinary close uses, because it is a different claim:
        // that one is the write the route's own transaction ends on, and this one is the first write of a
        // second transaction that then records the loss beside the refund. Two arms in one file sharing a
        // condition name is a site the transaction-miss register cannot tell apart, which is why that
        // register names them separately and why the two variables are separate here.
        //
        // The refund state this arm was taken on is pinned too, and so are both terms the price reads.
        // The figure is the earning after the refund, and that earning prices from `refundedMinor` and
        // from the row's own settled fold - `netRevenueOf`'s `refunded` arm takes the larger of the
        // column and `settledRefundOfStoredRow`, so a movement that raises one and not the other moves
        // the price. A refund recorded on this row between the read outside this transaction and this
        // claim leaves the status, the stamp and the dispute's own terms unchanged - `refunded` is
        // deliberately not a state that holds a refund (orders.ts), so a later refund on the same
        // payment is a write this tree allows - and a settlement appends a `refund_settled` movement and
        // rewrites the row's snapshot, which moves `stateVersion` and leaves the column and the status
        // exactly where they were. So the two pins are the two readings of the fold: a snapshot that is
        // current is only current for the version it was written at, and a snapshot that is not current
        // falls back to the column. Without both, the guard proves the row is still stamped and says
        // nothing about the figure it is about to price.
        //
        // The neighbouring claim above is the same shape and not the same terms, which is worth saying
        // because reading it as "the same two terms" is how this one came to be missing a term: its
        // abandoned branch pins `refundStatus` with the settled marker, because the figure that branch
        // writes is the marker, and this one pins `refundStatus` with the committed figure and the
        // version, because the figure this one writes prices from those. Each is the state its own write
        // is priced from. Both sit in an AND array because a pin on an absent column answers with an OR,
        // and a second OR key in this object would replace the stamp's own arms.
        const besideClosed = await tx.orders.updateMany({
          where: {
            id: order.id,
            status: order.status,
            needsReconciliationAt: { not: null },
            ...disputeStampWhere(),
            refundStatus: order.refundStatus,
            AND: [
              sameNumberAsRead("refundedMinor", order.refundedMinor ?? null),
              sameNumberAsRead("stateVersion", (order as { stateVersion?: number | null }).stateVersion ?? null),
            ],
          },
          data: {
            needsReconciliationAt: null,
            reconciliationClearedAt: besideNow,
            reconciliationClearedBy: req.user.id,
            reconciliationClearedReason: reason.slice(0, 500),
            chargebackLostAt: besideNow,
            chargebackLostMinor: besideMinor,
            ...(disputeId ? { chargebackLossIds: { push: [String(disputeId)] } } : {}),
          },
        });
        if (besideClosed.count !== 1) {
          throw new ChargebackCloseMovedOn(
            `order ${order.id} moved while the bank's loss was being recorded beside its refund, so nothing was written`,
          );
        }
        await tx.chargeback_disputes.upsert({
          where: { orderId_disputeId: { orderId: order.id, disputeId: String(disputeId) } },
          create: {
            orderId: order.id,
            disputeId: String(disputeId),
            paymentIntentId: String(order.paymentIntentId ?? ""),
            state: "lost",
            decidedAt: besideNow,
            lostMinor: besideMinor,
            lostAt: besideNow,
            recordedBy: req.user.id,
          },
          update: {
            state: "lost",
            decidedAt: besideNow,
            lostMinor: besideMinor,
            lostAt: besideNow,
            recordedBy: req.user.id,
          },
        });
        const lossEvent = await recordOrderEvent(
          tx,
          {
            orderId: order.id,
            kind: "chargeback_lost",
            actorType: "admin",
            actorId: req.user.id,
            discriminator: `dispute:${String(disputeId)}`,
            data: { disputeId, amountMinor: besideMinor, recordedBesideRefund: true },
          },
          { where: { id: order.id, needsReconciliationAt: null }, data: {} },
        );
        if (lossEvent.count !== 1 && lossEvent.seq === null) {
          throw new Error(
            `the log claim for the loss recorded beside the refund on order ${order.id} matched nothing, so nothing was written`,
          );
        }
      });

      await writeAuditLog({
        actorType: "admin",
        actorId: req.user.id,
        shopId: order.shopId,
        action: "order.reconciliation_chargeback_lost",
        targetType: "order",
        targetId: order.id,
        metadata: {
          status: order.status,
          completed: false,
          refunded: true,
          chargebackLostMinor: besideMinor,
          moneyMoved: false,
          // The two facts a reader needs to see why this write is right: a refund was deliberately
          // kept, and the figure came from the provider's dispute record rather than from a ledger
          // row this order does not have.
          refundKept: true,
          refundKeptMinor: Number(order.refundedMinor ?? 0),
          // The same fact in words, because an audit line is read by a person: a bare boolean beside a
          // number tells them a refund was kept without telling them what that means for this write.
          refundKeptSentence: `The refund of ${formatEgp(Number(order.refundedMinor ?? 0) / 100)} on this order was kept: it went back to the buyer before the bank took the payment, so this records the bank's loss beside it and leaves the refund exactly as it was.`,
          figureFrom: "dispute_record",
          providerAmountMinor,
          providerAsked: false,
        },
      });

      logger.warning(
        `Reconciliation recorded the bank's loss beside a settled refund for order ${order.id} by admin ${req.user.id}: ${formatEgp(besideMinor / 100)} recorded, refund of ${formatEgp(Number(order.refundedMinor ?? 0) / 100)} kept, status left ${order.status}. Reason: ${reason.slice(0, 200)}`,
      );

      return res.status(200).json({
        success: true,
        message: chargebackCloseReceipt({
          lost: formatEgp(besideMinor / 100),
          total: formatEgp(Number(order.total ?? 0)),
          cancelledRefund: null,
        }),
        // The fact as a field, so a caller does not have to parse the sentence: the refund on this
        // order was kept, and for how much.
        refundKept: { amountMinor: Number(order.refundedMinor ?? 0), status: order.refundStatus ?? null },
        order: {
          id: order.id,
          status: order.status,
          chargebackLostMinor: besideMinor,
        },
      });
    }

    // The amount cannot exceed what the order charged: a larger figure means
    // either the wrong order or a fee entered as the loss, and both would put a
    // number on this order that the payment does not support.
    const totalMinor = Math.round(Number(order.total ?? 0) * 100);
    if (totalMinor <= 0) {
      return sendApiError(
        res,
        409,
        "This order records no total, so the amount the bank took cannot be checked against it. Nothing was changed.",
      );
    }
    if (amountMinor > totalMinor) {
      return sendApiError(
        res,
        409,
        `The amount the bank took (${formatEgp(amountMinor / 100)}) is more than this order charged (${formatEgp(totalMinor / 100)}), so it cannot be this order's loss. Nothing was changed.`,
      );
    }

    // Row 3449: a loss smaller than the refund this order still owes the buyer is not the whole
    // story, and the arm below assumes it is. That arm cancels the queued refund and writes "nothing
    // is sent and nothing is owed" because the bank returned the buyer's money - true when the bank
    // took all of it, false when it took part. On the smaller loss the write leaves the difference
    // owed to the buyer with nothing on the order recording it: the refund status goes, the owed
    // figure goes, and what the buyer is still owed exists only in the two numbers that were just
    // written away.
    //
    // Refused rather than recorded, and the reason is the next row on this list: a remainder left
    // owed on a row carrying a loss has no exit, because every sweep and every queue that pays a
    // refund skips a row carrying a loss - `chargebackLossAbsentWhere` in
    // packages/utils/reconciliation-chargeback.ts, asked by `pendingRefundSweepWhere` and by the
    // admin queue's own filters. Writing it down would record money nothing can send. The queued
    // refund has to come down to what the bank took, and then the two figures agree and this close
    // is the whole story it claims to be.
    if (abandonedRefund && amountMinor < abandonedRefund.owedMinor) {
      return sendApiError(
        res,
        409,
        `The bank took ${formatEgp(amountMinor / 100)} and this order still owes the buyer ${formatEgp(abandonedRefund.owedMinor / 100)} in a refund that is queued. Recording the loss now would cancel that whole refund and leave ${formatEgp((abandonedRefund.owedMinor - amountMinor) / 100)} owed to the buyer with nothing on the order saying so. Nothing was changed. The queued refund has to come down to what the bank took before this loss can be recorded, and this screen can do that: bring the refund down to the bank's figure, then record the loss.`,
      );
    }

    // One conditional write, and the clause is the state this action read: a
    // status change, a second clear or a won dispute that took the stamp off in
    // between makes it match nothing, and the caller is told to reload rather
    // than recording a loss over a decision someone else made.
    //
    // The loss and the seller's debit are one commit. The debit is derived from the
    // loss this action writes, and a row whose refund was still pending carries
    // neither "disputed" nor a loss, so no earlier sync has written it: without this
    // the seller's wallet keeps the earning on money the bank took. The abandoned
    // refund is in the same commit for the same reason - a row must not end up with
    // the loss recorded and the refund still asking to be paid.
    const now = new Date();
    let reservationNotAttributable = false;
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // The figure this branch assigns is one column for the whole order, and a case
      // decision writes its own reservation into that column before anything is paid. With a
      // second case still holding one, assigning from the marker takes that case's money with
      // it - the state the case route refuses as reservation_not_attributable, and it refuses
      // it for exactly this reason: no formula can say which part of a pooled number belongs to
      // which case. This route has no case id to exclude, so the question it can answer is the
      // one that matters: more than one case still holding the order means the figure is not
      // attributable, and a person settles the others first. One holder is the ordinary shape
      // here - the case whose refund was queued - and its reservation is the refund this close
      // is cancelling, so it does not refuse itself.
      //
      // "Holding" is the count's own definition rather than a reservation: a case whose status
      // is open or awaiting_seller is holding the order whether or not it has money reserved,
      // and the count asks for either. That is deliberate - a case still open can take a
      // decision that writes into this same pooled figure, so the figure is not attributable
      // either way.
      //
      // This runs before every other write in the transaction, including the notice re-arm
      // below, because the refusal it raises says nothing was written. Today the two cannot
      // both run: the re-arm runs only on manual_pending, and lostChargebackCloseable never
      // asks the provider for that status, so the abandoned arm - the only way into this
      // guard - is never taken on a manual_pending row. The ordering is what keeps the
      // sentence true if either of those rules changes, instead of leaving it to two files
      // staying in step.
      //
      // Hard to reach is why the arm beside this one carries this guard, not why this one can
      // skip it: a row can carry two cases, both holding, and the pooled figure would silently
      // lose the one this close knows nothing about.
      if (abandonedRefund) {
        // Both types of orderId: a holding case the typed read cannot see makes the pooled figure
        // unattributable, which is what the arm below refuses over.
        const holdingCases = await countOrderCasesWhere(tx, order.id, (row) =>
          (HOLDING_CASE_STATUSES as readonly string[]).includes(String(row.status)) || (RESERVATION_HOLDING_REFUND_STATUSES as readonly string[]).includes(String(row.refundStatus)),
        );
        if (Number(holdingCases) > 1) {
          reservationNotAttributable = true;
          return;
        }
      }

      // The dispute row this close decides, in the same commit as the loss it records. Written
      // here rather than on the module client before the transaction opened, because the two are
      // one decision: a failed commit used to leave the row saying the bank kept the money while
      // the order still read as unresolved, and every later read of the dispute record prices it.
      if (recordDisputeLoss && disputeId) {
        await tx.chargeback_disputes.upsert({
          where: { orderId_disputeId: { orderId: order.id, disputeId } },
          create: {
            orderId: order.id,
            disputeId,
            paymentIntentId: String(order.paymentIntentId ?? ""),
            state: "lost",
            decidedAt: new Date(),
          },
          update: { state: "lost", decidedAt: new Date() },
        });
      }

      // The hand-refund notice stamp belongs to one entry into manual_pending, and this
      // close is one of the ways out of it: the abandoned refund below writes the status
      // to null. Its own compare-and-set, guarded on the status it is leaving, with the
      // count read - a miss is benign only when the order carries no refund status at
      // all, which is the rule every other exit follows - and any other miss rolls the
      // close back rather than un-arming a notice for a refund this close does not own.
      if (String(order.refundStatus ?? "").trim() === "manual_pending") {
        const rearmed = await tx.orders.updateMany({
          where: { id: order.id, refundStatus: "manual_pending" },
          data: { refundNotifiedAt: null },
        });
        if (rearmed?.count !== 1) {
          const current = await tx.orders.findUnique({
            where: { id: order.id },
            select: { refundStatus: true },
          });
          if ((current?.refundStatus ?? null) !== null) {
            // The marker, not a plain error: the re-arm missed because the refund status is no
            // longer the one this close read, which is the row moving and is the fact the marker's
            // sentence names. Nothing was written either way - the throw rejects the transaction,
            // and the re-arm is inside it - so the person can be told to reload rather than given a
            // 500. This is the arm the live harness reached.
            throw new ChargebackCloseMovedOn(
              `order ${order.id} was not holding the manual_pending this close read, so its hand-refund notice was not cleared and nothing was written`,
            );
          }
        }
      }
      // The reservation this close ends, read inside the transaction and before the write
      // below clears the fields that measure it. The figure is answered from `refundedMinor`
      // and the settled marker, and that write nulls both, so a read after it falls back to
      // the order's total - which on a partial hand refund over a larger order is either too
      // much to release (nothing_to_release) or the wrong figure.
      //
      // The invariant this fixes is the one a reviewer can check and a later change has to
      // keep: after the release, refundedMinor equals refundSettledMinor - only money that
      // really moved stays recorded as refunded.
      const reservationRefund =
        !abandonedRefund && String(order.refundStatus ?? "").trim() === "manual_pending"
          ? await tx.orders.findUnique({
              where: { id: order.id },
              select: {
                total: true,
                refundStatus: true,
                refundOwedMinor: true,
                // The committed figure, and the one the release is measured against: after the
                // release this row equals `refundSettledMinor`, because only money that really
                // moved stays recorded as refunded. Selected here rather than read above for the
                // reason the comment gives - this write nulls the fields that measure it.
                refundedMinor: true,
                refundSettledMinor: true,
                refundSettledBaseMinor: true,
              },
            })
          : null;
      // Only a row that carries the settled-base marker is released at all. The marker is what
      // says how much of the commitment had already moved when it was written; without it a row
      // written before the column existed - which no current writer produces - cannot say which
      // part of its commitment is money that moved and which part is the cap nobody paid, so the
      // release is skipped and the row goes to a person. The reservation still comes off the row
      // below, so the seller's hold is released; only the recorded figure is left alone.
      // The figure released is the whole commitment, not the cap. The writer floors what it
      // writes at `refundSettledMinor` - money that moved is not releasable - so releasing
      // everything the row records leaves `refundedMinor` equal to `refundSettledMinor` in every
      // shape, which is the invariant ten lines above. The cap arithmetic could not deliver it:
      // measured, 500.00 committed with a 300.00 cap released 300.00 and left 200.00 recorded as
      // refunded money that never moved, and a cap below the money that settled released less than
      // nothing at all. The two agree on every row whose cap and commitment were written together,
      // and they part on exactly the row this arm exists to keep honest - a hand write, a row from
      // before the reduce route guarded this arm, or a future writer that lowers a cap.
      //
      // The base is not subtracted here on purpose. It exists so the CAP arithmetic does not charge
      // the order's whole history to one obligation; against the commitment, subtracting it again
      // would leave the row above the money that did move. The marker is still required for the
      // release to run at all - a row written before the column existed cannot say which part of
      // its commitment moved, so it is left for a person rather than guessed at.
      const releaseMinor =
        reservationRefund &&
        reservationRefund.refundSettledBaseMinor !== null &&
        reservationRefund.refundSettledBaseMinor !== undefined
          ? Math.max(0, Math.round(Number(reservationRefund.refundedMinor ?? 0)))
          : 0;

      // The guard the close writes under, built once because the arm below also asks it as a
      // read before it releases anything: a row that has already left the queue is answered
      // with the 409 that says so, not with the release's refusal.
      const closeWhere = {
        id: order.id,
        // The status this read, not a literal: the guard above accepted it as a
        // paid order, and matching its own value keeps the write a compare-and-set
        // on the row that was read.
        status: order.status,
        needsReconciliationAt: { not: null },
        // Row 1189: the kind the dispute handler writes, or the sentence on a row stamped
        // before the kind existed. Matching the sentence alone is what made an edited
        // sentence turn this close into a write that matches nothing.
        ...disputeStampWhere(),
        // The refund state the arm was taken on, for the same reason, when that state
        // is the one being abandoned: a refund that settled in between writes
        // "refunded" and makes this match nothing. The reservation arm compares
        // against `order.refundStatus` - the value from the read outside this
        // transaction, which is what the arm was decided on - and not against
        // `reservationRefund.refundStatus`. The second was the version here first, and
        // it guarded nothing: a where clause comparing a column to the value just read
        // from that column matches by construction. Matching the value the arm was
        // taken on is what makes a row that moved in between match nothing.
        ...(abandonedRefund
          ? {
              refundStatus: abandonedRefund.status,
              // The figure this branch writes is the marker the order read holds, so the
              // marker has to be the one that read saw: a marker that moved in between
              // makes this match nothing and the close refuses rather than writing a
              // stale figure over a fresher one.
              //
              // Nested in AND rather than spread beside the dispute stamp above. An absent
              // marker answers with an OR - unset() is an OR of a null match and an isSet:
              // false match - and two OR keys in one object literal are one key: the later
              // spread would replace the stamp's four arms, and this write would then match
              // any row carrying the same id, status, stamp time and refund status,
              // whatever stamp put it in the queue. That is the guard the comment above the
              // where exists to keep, and it was dropped on exactly the rows that carry no
              // marker. unset's own header asks for the AND array for this reason.
              AND: [sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null)],
            }
          : reservationRefund
            ? { refundStatus: order.refundStatus }
            : {}),
      };
      // The release runs before the write below, and that order is the guard: the write
      // clears `refundStatus` in the same transaction, and a release that ran after it
      // would read its own transaction's clear - a null status - and the clause that keeps
      // the release off a refunded row would then match nothing on a row this transaction
      // had just emptied, refusing the close on every hand refund it exists to cancel. Run
      // first, the clause is evaluated against the status the row still holds.
      //
      // The cost of running first is that a release which commits without the close is a
      // released reservation with no loss recorded over it, so a miss below rolls the whole
      // transaction back rather than returning.
      if (releaseMinor > 0) {
        // The same guard the write below carries, asked as a read first. A row that has left
        // the queue is the 409 that says so, and it is taken before anything is released so
        // that sentence stays true. The release's own refusal then means only what it should -
        // the figure moved, or the status is one that must never be lowered - and both of
        // those stay loud.
        //
        // It is raised as the marker rather than returned, because the re-arm above has
        // already written `refundNotifiedAt: null` in this same transaction: returning from an
        // interactive transaction commits what it wrote, so a return here would clear a notice
        // and answer "nothing was written" over a row that had just been changed.
        const stillWaiting = await tx.orders.count({ where: closeWhere });
        if (Number(stillWaiting) !== 1) {
          throw new ChargebackCloseMovedOn(
            `order ${order.id} left the reconciliation queue before the hand refund this close cancelled was released, so the close wrote nothing on the order`,
          );
        }
        const released = await releaseRefundedMinor({
          tx,
          orderId: order.id,
          amountMinor: releaseMinor,
          // The close that made the release necessary, under the same identity its own
          // `chargeback_lost` event carries below: the dispute when the order names one, the close
          // when it does not. A second close of the same row finds the key and appends nothing.
          discriminator: disputeId ? `dispute:${disputeId}:released` : `close:${order.id}:released`,
          actorType: "admin",
          actorId: req.user.id,
        });
        if (!released.ok && released.reason === "conflict") {
          // The release's compare-and-set missed on the refund status it read, so the row moved -
          // the marker's own terms - and the release wrote nothing. Its refusal carries the status
          // it saw for a sentence that named it; this route answers one sentence for every arm
          // where the row moved, which is what keeps them from disagreeing with each other.
          throw new ChargebackCloseMovedOn(
            `order ${order.id} moved while the hand refund this close cancelled was being released, so nothing was written`,
          );
        }
      }

      // The dispute ids this close names: its own, plus the one a legacy loss still carries in
      // `chargebackDisputeId`, so that loss stays in the roll-up instead of being replaced by this one.
      const lossIdsToName = disputeId ? chargebackLossIdsToName(order, disputeId) : [];

      // The status each arm below writes, decided from the figure that arm leaves on the row (row
      // 4,439). One helper, three arms: a row whose own record says a refund happened keeps it
      // priced, a row with no figure is cleared exactly as it was.
      const settledToRecord =
        order.refundSettledMinor === null || order.refundSettledMinor === undefined
          ? null
          : Math.max(0, Math.round(Number(order.refundSettledMinor)));
      const abandonedClose = refundCloseWrite({
        refundedMinor: settledToRecord,
        refundSettledMinor: settledToRecord,
        now,
        providerSaidNone: true,
      });
      const reservationClose = refundCloseWrite({
        // The figure this close LEAVES, not the one it read: the release above takes `releaseMinor`
        // off the column before this write runs, so a row whose whole reservation came off ends at
        // zero and is cleared, while a row the release left alone (no base marker to price from)
        // keeps its figure and therefore its status. Pricing the guard from the read would have
        // kept a refund priced on a row the close had just emptied.
        refundedMinor: Math.max(0, Math.round(Number(order.refundedMinor ?? 0)) - releaseMinor),
        refundSettledMinor: order.refundSettledMinor ?? null,
        now,
        providerSaidNone: true,
      });
      const disputedClose = refundCloseWrite({
        refundedMinor: order.refundedMinor ?? null,
        refundSettledMinor: order.refundSettledMinor ?? null,
        now,
        providerSaidNone: true,
      });
      const closed = await tx.orders.updateMany({
        where: closeWhere,
        data: {
          needsReconciliationAt: null,
          reconciliationClearedAt: now,
          reconciliationClearedBy: req.user.id,
          reconciliationClearedReason: reason.slice(0, 500),
          // The loss is named, not written as a bare figure (row 2054). The columns are the roll-up of
          // the disputes the order names, and this close can land on a row that already carries an
          // earlier loss on the same payment: writing the figure here would replace that loss with
          // this one. The id is named with this write and the figure recomputed from the ledger below,
          // which is the same derivation every other arm uses.
          //
          // A row whose dispute id cannot be read keeps the old write, because a figure with no
          // identity cannot be recomputed and dropping it would report the seller's revenue as whole.
          ...(lossIdsToName.length > 0
            ? { chargebackLossIds: { push: lossIdsToName } }
            // The bank's figure, written BEFORE the sync on purpose, because the ledger writer
            // prices this order's debit FROM this column: `chargebackEntryFor` caps the debit at
            // what the shop earned and at this figure, so a row that reaches the sync with no
            // figure recorded is debited the whole earning - a bank that took 100.00 taking 306.00
            // out of the wallet. It is overwritten below with the debit the sync actually wrote, so
            // what the order keeps is the wallet's figure and the request is only the cap's input.
            : { chargebackLostMinor: amountMinor, chargebackLostAt: now }),
          // The queued refund ends here. Nothing is sent and nothing is owed: the
          // provider holds no refund on this payment, and the buyer's money came back
          // through the bank. Left behind, the status would keep the row in the refund
          // queue asking a person to pay money the bank already returned.
          ...(abandonedRefund
            ? {
                // The row's own figure decides the status (row 4,439): the committed figure below
                // is what the marker says moved, and when it is real the close keeps the refund
                // priced instead of erasing it, with the marker saying the provider reported none.
                ...(abandonedClose.keepsStatus
                  ? {
                      refundStatus: "refunded",
                      refundSettledMinor: abandonedClose.settledMinor,
                      ...(abandonedClose.saidNoneAt
                        ? { refundProviderSaidNoneAt: abandonedClose.saidNoneAt }
                        : {}),
                    }
                  : { refundStatus: null }),
                refundOwedMinor: null,
                refundSettledBaseMinor: null,
                // The committed figure ends at what the marker says actually moved - the
                // invariant this file states above the reservation arm: after a release,
                // refundedMinor equals refundSettledMinor, and only money that really went
                // back stays recorded as refunded. Assigning the marker is that invariant by
                // construction, where subtracting a reservation would not be: there is no base
                // to price from here, because this same write nulls the base the reservation
                // arm prices its release from. An absent marker means no refunded money is on
                // record and the figure goes with it; a marker at zero says the same thing
                // written down; a marker above zero is the money that moved, and it stays.
                refundedMinor: settledToRecord,
                refundNote:
                  `The refund queued on this order was not sent: the bank took the payment back through a chargeback and the payment provider shows no refund on it. Abandoned by the reconciliation close: ${reason}`.slice(
                    0,
                    500,
                  ),
              }
            : {}),
          // The reservation arm ends the same way and for the same reason. A hand refund
          // the chargeback cancelled is not a refund anybody will send: the bank already
          // returned the buyer's money. Left on the row, manual_pending keeps
          // reservedRefundHoldMinorForShop reading a live reservation, so the seller's
          // available figure stays reduced for a payout that will never happen.
          //
          // The refund queue will not pay this row: it excludes a row carrying a loss, through
          // `chargebackLossAbsentWhere` (packages/utils/reconciliation-chargeback.ts) - the rule,
          // named rather than a line, because the line this cited had drifted off the arithmetic it
          // claimed to be. The case's own close releases a reservation on
          // the case path instead (case-decision.ts:579), so this close is not the only
          // writer that releases one.
          //
          // The note is the one order-cancel's loss branch writes, so every loss path says
          // the same sentence about the same event.
          ...(reservationRefund
            ? {
                // Same rule, same guard (row 4,439): a row whose own figure records money that
                // went back keeps it priced when the reservation comes off.
                ...(reservationClose.keepsStatus
                  ? {
                      refundStatus: "refunded",
                      refundSettledMinor: reservationClose.settledMinor,
                      ...(reservationClose.saidNoneAt
                        ? { refundProviderSaidNoneAt: reservationClose.saidNoneAt }
                        : {}),
                    }
                  : { refundStatus: null }),
                refundOwedMinor: null,
                refundSettledBaseMinor: null,
                refundNote: CHARGEBACK_LOSS_NO_REFUND_NOTE,
              }
            : {}),
        },
      });
      if (closed.count !== 1) {
        // A release that already lowered the figure above must not commit without this
        // write: leaving here would put the reservation off the row with no loss recorded
        // over it, which is the half-commit the release's own guard exists to prevent. The
        // marker rejects the transaction, so the release rolls back with it either way.
        if (releaseMinor > 0) {
          throw new ChargebackCloseMovedOn(
            `order ${order.id} moved while the chargeback loss was being recorded on it, so the hand refund this close cancelled was not released and the close wrote nothing on the order`,
          );
        }
        // This arm used to reason only about the release - "nothing released means the row
        // simply moved, and that is the 409" - and that is true of the release and false of
        // the re-arm above, which has already written `refundNotifiedAt: null` on a
        // manual_pending row. A return here committed it and made the 409's "nothing was
        // written" untrue, which is the same defect one arm later than the release's own.
        throw new ChargebackCloseMovedOn(
          `order ${order.id} was no longer the row this close read when the loss was written, so the close wrote nothing on the order`,
        );
      }

      // The abandoned arm moved the committed figure - it assigned the marker over it - so the
      // order's log says what moved, in the same commit, before anything else reads the row. The
      // movement is signed because the assignment can also raise the figure: a marker standing
      // above the reservation is money that moved and was never recorded as committed, and the
      // writer picks the kind from the direction. Keyed on the close's own identity, so a
      // re-delivered close finds its row rather than appending a second movement.
      if (abandonedRefund) {
        const markerAfter =
          order.refundSettledMinor === null || order.refundSettledMinor === undefined
            ? 0
            : Math.max(0, Math.round(Number(order.refundSettledMinor)));
        const recordedBefore = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
        await recordRefundMovementIn({
          tx,
          orderId: order.id,
          movementMinor: markerAfter - recordedBefore,
          discriminator: disputeId ? `dispute:${disputeId}:abandoned` : `close:${order.id}:abandoned`,
          actorType: "admin",
          actorId: req.user.id,
        });
      }

      // The seller's money, released in the same commit as the loss. The reservation came
      // off the row with the status, so the hold is already gone; this is the other half:
      // the order's recorded refund comes down to the money that actually moved, or the
      // shop keeps a refund on its books that nobody ever sent. releaseRefundedMinor
      // decrements under a guard on the value it read and leaves refundSettledMinor alone,
      // so a settled partial keeps standing. nothing_to_release is the row that already
      // answered this way; a conflict means the row moved inside this transaction and
      // rolls the close back rather than leaving the loss recorded over a stale figure.
      // The dispute's own status goes with the stamp. This close cleared the stamp and
      // wrote no refundStatus, so an order the dispute handler had marked "disputed"
      // kept it: the case route went on refusing with "record what the bank decided on
      // the reconciliation queue first" over a queue row that was gone. Scoped to
      // "disputed", so a reservation or a real refund state is never erased here, and
      // guarded on the value this action read: a zero match means the row moved after
      // the loss was written, and that rolls the whole close back rather than leaving
      // an order still marked disputed with a loss on it - the same dead end in a
      // smaller form.
      if (String(order.refundStatus ?? "").trim() === "disputed") {
        const unstamped = await tx.orders.updateMany({
          where: { id: order.id, refundStatus: "disputed" },
          // The figure decides, as it does in the two arms above (row 4,439): a disputed row that
          // records a refund which really went back keeps it priced rather than losing it with the
          // stamp, and the marker records that the provider reported none on it.
          data: {
            ...(disputedClose.keepsStatus
              ? {
                  refundStatus: "refunded",
                  refundSettledMinor: disputedClose.settledMinor,
                  ...(disputedClose.saidNoneAt ? { refundProviderSaidNoneAt: disputedClose.saidNoneAt } : {}),
                }
              : { refundStatus: null }),
          },
        });
        if (unstamped.count !== 1) {
          // The write is scoped to `{ id, refundStatus: "disputed" }`, so it can miss for two
          // reasons and no others: the refund status is no longer the one this close read, or the
          // order is gone. Both are the marker's opening fact - the order no longer matches the
          // reconciliation row this close read - and the sentence's specifics (nothing on the order
          // was changed, the loss was not recorded, the refund it would have cancelled was left
          // alone, the hand-refund notice was not cleared) hold on the rollback either way. This arm
          // used to answer a 500 on the reading that the truth here was "it could not be cleared"
          // rather than "the row moved"; a clear that misses on a status clause misses because the
          // status is not the value it read, which is the same fact in the marker's own terms.
          throw new ChargebackCloseMovedOn(
            `the row moved while the chargeback loss was being recorded on order ${order.id}, so its disputed refund status was not cleared and nothing was written`,
          );
        }
      }

      // What the person recorded as taken, on the dispute it belongs to. In the same
      // transaction as the order's own figures because the two are one fact: an amount
      // that survived a rolled-back order write, or a loss on the order with no dispute
      // row naming it, would put the money and the dispute out of step for the next
      // reader - and the record is what the ledger keys its chargeback rows on.
      if (disputeId) {
        const recordedLoss = await tx.chargeback_disputes.updateMany({
          where: { orderId: order.id, disputeId },
          data: { lostMinor: amountMinor, lostAt: now, recordedBy: req.user.id },
        });
        if (recordedLoss.count !== 1) {
          // Deliberately a plain error, and therefore a 500. Nothing was written - the throw
          // rejects the transaction - but the marker's sentence would be false in the part that
          // matters: this order's status, stamp and refund did not move, a dispute record the route
          // read a moment ago is gone. Reloading cannot be promised to help, because the route
          // cannot tell a record someone deleted from one this build never found, and a refusal that
          // tells a person to retry something that cannot work is worse than an alarm. The row this
          // serves records that as a legitimate outcome rather than a gap.
          throw new Error(
            `the dispute record for ${disputeId} on order ${order.id} was not there to carry the loss, so nothing was written`,
          );
        }
      }

      // The loss on the order's own log. Everything above writes columns: the stamp off, the
      // amount taken, the refund this close cancelled, the dispute's own row, the seller's
      // debit. None of it says what happened, so the order's state projection never learns
      // the money is disputed, and a reader that folds the log instead of trusting the
      // snapshot (orderStateForScreen on a row whose snapshot is not current, the nightly
      // replay) sees an order that is still simply paid.
      //
      // The provider path already writes this kind when the bank's closed event arrives
      // (chargeback-order-writes.ts). This is the second writer: the loss a person records
      // when that event never came, and the one a row with no dispute behind it has.
      //
      // The key is the fact and not the writer. `dispute:<id>` is the provider path's own
      // discriminator, so a row whose closed event did arrive finds its event here and
      // appends nothing: the loss is one fact, and two writers of it must not make two rows.
      // A close with no dispute behind it has no id to key on, so it keys on the close
      // itself, `close:<orderId>`. Nothing reads a discriminator's prefix - the log is read
      // by kind and order (the replay folds by kind, settle-pending-refund reads one kind of
      // one order, the order screen reads the order's own log) - so the two shapes are free
      // to differ, and the convention is written where the kinds are declared.
      //
      // A count of 0 means one of two things, and they are not the same: the provider's row
      // already stands for this fact (seq non-null, which is what sharing the key is for and
      // not a failure), or the claim below matched nothing and the append did not happen at
      // all (seq null). The second is unreachable today - the claim is a value this
      // transaction wrote a few lines above, and a concurrent writer is a write conflict
      // rather than a miss - and it is exactly the state this patch exists to remove, so it
      // rolls the close back instead of returning a 200 over a log that was never written.
      const lossEvent = await recordOrderEvent(
        tx,
        {
          orderId: order.id,
          kind: "chargeback_lost",
          // The person recording it, not the bank: on this path nothing arrived from the
          // provider to tell us, and the webhook's own row says "provider" for that reason.
          actorType: "admin",
          actorId: req.user.id,
          discriminator: disputeId ? `dispute:${disputeId}` : `close:${order.id}`,
          data: { disputeId, amountMinor },
        },
        {
          // The row this transaction just closed, as the claim: the stamp it cleared is the
          // compare-and-set. No columns are assigned here - the close wrote every one of them
          // above, and this write only advances the log and the snapshot that folds it.
          where: { id: order.id, needsReconciliationAt: null },
          data: {},
        },
      );
      if (lossEvent.count !== 1 && lossEvent.seq === null) {
        // Also deliberately plain. The claim is pinned to the row this transaction has just written,
        // so a miss means the row it claimed is not the row it read - a deleted or replaced order -
        // rather than a status, stamp or refund that moved under a read. That is a defect, not a
        // race, and "reload and act again" would be advice nobody can stand behind. It stays loud.
        throw new Error(
          `the log claim for the loss on order ${order.id} matched nothing, so the loss was not written to its log and nothing was written`,
        );
      }

      // The seller's side of the loss. The writer derives the debit from the fields
      // just written, its key carries the dispute's id, and an order the dispute handler
      // had already marked "disputed" has the row from that sync - so this writes
      // nothing twice and is the only thing that writes it at all on a row whose refund
      // was still pending.
      const syncResult = await syncSellerLedgerInTransaction(order.id, tx);

      // The figure, derived, and it runs HERE rather than before the sync - the order is the whole
      // point. The id this close named is written above and the sync above is what writes each lost
      // dispute's debit; a roll-up asked before it found no row under the id it was given, answered
      // `missing-ledger-row`, and left the column null - so the receipt, the audit row and the
      // sentence all reported a loss of 0.00 over a ledger that held the shop's whole earning. The
      // sum is the roll-up rather than a second guess at it, and it is idempotent: a re-delivered
      // close recomputes the same number.
      //
      // A `missing-ledger-row` here is a defect and not a race: the sync this transaction just ran
      // writes a debit for every dispute the row names, so a sum that cannot find one means the two
      // disagree about the same order inside one commit. It throws rather than closing the row with
      // no figure on it, which is the shape this whole close exists to prevent.
      if (lossIdsToName.length > 0) {
        const rolled = await recomputeChargebackLoss(tx, {
          orderId: order.id,
          ids: [...chargebackLossIdsOf(order), ...lossIdsToName],
          now,
        });
        // A row with no debit is not a fault on its own. The planner refuses one for an order the
        // platform did not collect - a destination charge, or a row whose platform fee was never
        // recorded, so the seller earned nothing - and there the wallet gives up nothing, so there
        // is no loss to record and the close is correct: the columns keep what they hold and the
        // reported figure is zero, which is what the receipt then says beside the bank's figure.
        // Refusing that close would answer 500 on a row the base closed, for a state this route
        // exists to handle.
        //
        // What IS a fault is the writer saying it wrote the debit and this transaction's own sum
        // not finding it: one commit, two views of the same ledger. That is the only case this
        // throws on, and it names the key so the reader knows which row went missing.
        if (rolled === "missing-ledger-row") {
          const namedKeys = [...chargebackLossIdsOf(order), ...lossIdsToName].map((id) =>
            chargebackDisputeKeyOf(order.id, id),
          );
          const wroteOne = namedKeys.find((key) => syncResult.written.includes(key));
          if (wroteOne) {
            throw new Error(
              `the sync wrote ${wroteOne} and the roll-up for order ${order.id} cannot see that row in the same transaction, so the loss cannot be recorded and nothing was written`,
            );
          }
        }
      }

      // The figure the order keeps, read from the ledger and then from the row, never from the
      // request. Two things make that necessary and both were measured: the debit the writer just
      // wrote is capped at what the shop earned on the order, so a bank's 340.00 becomes a 306.00
      // loss; and on a row that names no dispute the column has nothing to be recomputed from, so
      // this is the one arm that has to write it here. The named figure is not lost - it travels in
      // the audit metadata and in the receipt under `chargebackLossMinor`, because it is a fact
      // about the bank and the difference is the platform's to carry.
      if (lossIdsToName.length === 0) {
        const legacyDebit = (await tx.ledger_entries.findFirst({
          where: { idempotencyKey: legacyChargebackKeyOf(order.id) },
          select: { amountMinor: true, direction: true },
        })) as { amountMinor: number; direction: string } | null;
        // The figure is the wallet's, and the absence of one is a fact this write has to record too.
        // The close's own update put the bank's figure on the row because the writer prices the
        // debit from that column; on a row the planner will not debit - nothing to earn on, a
        // destination charge, a fee that was never recorded - no debit comes back, and a row that
        // kept the request's figure would record a loss the shop's wallet never gave up. So the
        // column is written from the read in both cases: the debit when there is one, nothing when
        // there is not. That is the same answer the arm that names its disputes gives (a recompute
        // over an empty ledger writes 0), and it is why the two arms cannot disagree about one
        // fact any more.
        const debitMinor =
          legacyDebit && legacyDebit.direction === "debit"
            ? Math.max(0, Math.round(Number(legacyDebit.amountMinor ?? 0)))
            : null;
        const wroteFigure = await tx.orders.updateMany({
          where: { id: order.id, needsReconciliationAt: null },
          data: { chargebackLostMinor: debitMinor && debitMinor > 0 ? debitMinor : null },
        });
        // A miss here is the same fact as a miss on the write above: the row left the queue
        // between the read and this write. It rolls the transaction back rather than closing
        // an order with no loss figure on it, which is the shape this whole close exists to
        // prevent - a stamp cleared over money nothing records.
        if (Number(wroteFigure?.count ?? 0) !== 1) {
          throw new ChargebackCloseMovedOn(
            `order ${order.id} left the reconciliation queue before the loss the ledger recorded could be written on it, so the close wrote nothing`,
          );
        }
      }
      const closedRow = (await tx.orders.findUnique({
        where: { id: order.id },
        select: { chargebackLostMinor: true },
      })) as { chargebackLostMinor: number | null } | null;
      recordedLossMinor = Math.max(0, Math.round(Number(closedRow?.chargebackLostMinor ?? 0)));
      // A close that recorded nothing says where the money was instead of naming a party as having
      // carried a loss nobody recorded. The writer's own report picks the sentence: a row the platform
      // never collected is `destination-charge`, a fee that was never recorded leaves a
      // `chargeback-unknown` refusal against the dispute's key, and anything else that planned no debit
      // is a wallet whose earning had already gone.
      if (recordedLossMinor === 0) {
        nothingRecordedBecause =
          syncResult.earningWhy === "destination-charge"
            ? "never-collected"
            : syncResult.refusals.some(
                  (refusal) =>
                    refusal.reason === "chargeback-unknown" &&
                    refusal.movementKey.startsWith(`order:${order.id}:chargeback`),
                )
              ? "fee-never-recorded"
              : "earning-already-gone";
      }

      await writeAuditLog({
        actorType: "admin",
        actorId: req.user.id,
        shopId: order.shopId,
        action: "order.reconciliation_chargeback_lost",
        targetType: "order",
        targetId: order.id,
        metadata: {
          status: order.status,
          completed: false,
          refunded: false,
          // The order's own field as well as this row's: the number a report reads
          // is on the order, and a log is not a field. Read back from the row rather than
          // echoed from the request - the two differ whenever the loss is larger than what
          // the shop earned, and a log carrying the request would record money the order
          // never kept.
          chargebackLostMinor: recordedLossMinor,
          // The bank's figure under its own name, so a reader of the log can see the
          // difference and that the platform carried it.
          chargebackLossMinor: amountMinor,
          totalMinor,
          // Named so a reader can see this action took no money and moved none.
          providerAsked: abandonedRefund !== null,
          moneyMoved: false,
          // The refund that was expected on this order and will never be sent. This is
          // the only record that one was ever owed: the order's own fields are cleared
          // by the same commit, and nothing else was written when the refund was queued.
          ...(abandonedRefund
            ? {
                refundAbandoned: true,
                refundAbandonedMinor: abandonedRefund.owedMinor,
                refundAbandonedStatus: abandonedRefund.status,
              }
            : {}),
        },
        requestId: req.requestId ?? null,
      }, tx, { throwOnFailure: true });
    });
    if (reservationNotAttributable) {
      return sendApiError(
        res,
        409,
        "This order has more than one case still holding its refund, so the refund figure it records cannot be attributed to this one. A case counts whether it is still open or it still has a refund reserved on it, so a closed case with a reservation counts too. Nothing was written: cancelling the queued refund here could take another case's money with it. Settle or close the other case first, then record the loss.",
      );
    }
    // The seller hears it, after the commit rather than inside it: the sentence says the
    // sale stops counting, and by now the debit exists. Best effort, because a close that
    // has committed must not be turned into an error by a notice - a retry would find the
    // row closed and change nothing, so the seller would never hear either. Once only: the
    // close's own stamp guard means this write matched once for this row.
    await tellSellerChargebackClosedOrder({ id: order.id, shopId: order.shopId });
    // The buyer hears it too, and on this arm that is the whole point: this close records the bank's
    // loss at the bank's figure and nulls the refund, so the refund the buyer was owed is not sent and
    // nothing else tells them. The hand-settle path says this in the same words, from the same
    // function, because one decision spoken in two voices is two decisions to the person reading them.
    //
    // After the commit, best effort, for the seller notice's own reasons: a close that has committed
    // must not be turned into an error by a notice, and a retry would find the row closed and send
    // nothing at all. Only on the arm that clears a refund somebody was owed: the abandoned arm already
    // cancelled one and reports it in the receipt, and the ordinary arm closes a row that was never
    // waiting on a payout. The figure is the refund the buyer was promised, not the bank's - the
    // sentence is about the refund that is not being sent.
    //
    // Wrapped, because "best effort" has to mean it: an unwrapped await here throws out of a route
    // whose transaction has already committed, and the route's classifier answers a write conflict -
    // `MONEY_REFUSALS.chargebackCloseWriteConflict`, which says the close wrote nothing - over a row
    // where the loss is recorded and the refund is already nulled. That is a false sentence about
    // money, which is worse than the missing notice this write exists to fix.
    const closedARefundTheBuyerWasOwed =
      !abandonedRefund && String(order.refundStatus ?? "").trim() === "manual_pending";
    if (closedARefundTheBuyerWasOwed && order.userId) {
      const closedCopy = chargebackLossClosedBuyerCopy(
        refundStillOwedMinor(order),
        order.orderNumber
      );
      try {
        await prisma.notifications.create({
          data: {
            title: closedCopy.title,
            message: closedCopy.message,
            creatorId: order.userId,
            receiverId: order.userId,
            redirect_link: `/order/${order.id}`,
          },
        });
      } catch (error: any) {
        logger.warning(
          `Could not tell the buyer of order ${order.id} that a chargeback loss closed their refund: ${error?.message || error}`,
        );
      }
    }

    logger.warning(
      `Reconciliation closed as a lost chargeback for order ${order.id} by admin ${req.user.id}: ${formatEgp(amountMinor / 100)} of ${formatEgp(totalMinor / 100)} taken, status left ${order.status}. Reason: ${reason.slice(0, 200)}`,
    );

    return res.status(200).json({
      success: true,
      // One receipt per path. On a row whose refund was still pending this close cancelled
      // a refund the buyer was owed, and the sentence that says "nothing was moved" cannot
      // be the only confirmation of that: it is true of the money and false of the decision.
      message: chargebackCloseReceipt({
        // The row's figure, not the request's: the debit is capped at what the shop earned, and the
        // sentence names both when they differ rather than reporting the bank's number as the loss.
        lost: formatEgp(recordedLossMinor / 100),
        total: formatEgp(totalMinor / 100),
        bankTook: formatEgp(amountMinor / 100),
        platformCarried: formatEgp(Math.max(0, amountMinor - recordedLossMinor) / 100),
        // A close that recorded nothing says so, and says where the money was instead of naming a
        // party as having carried a loss nobody recorded. The writer's own report picks the sentence:
        // a row the platform never collected is `destination-charge`, a fee that was never recorded
        // leaves a `chargeback-unknown` refusal against the dispute's key, and anything else that
        // planned no debit is a wallet whose earning had already gone.
        nothingRecordedBecause,
        // No owed clause at zero: a refund that owed nothing because the money had
        // already gone back is not "a queued refund of 0.00 was cancelled", and a
        // zero in a money sentence reads as a formatting fault or as an instruction
        // to send nothing. The status sentence carries the state instead.
        cancelledRefund:
          abandonedRefund && abandonedRefund.owedMinor > 0
            ? formatEgp(abandonedRefund.owedMinor / 100)
            : null,
      }),
      // The bank's figure as its own field, under the name this codebase already uses for "the
      // figure the caller named" (refund-queue.ts:687, and the hand-payout route's own answer). A
      // caller that wants what the order recorded reads `order.chargebackLostMinor`.
      chargebackLossMinor: amountMinor,
      // The same fact as a field, so a caller does not have to parse the sentence to know
      // a refund was cancelled and for how much.
      ...(abandonedRefund
        ? {
            refundAbandoned: {
              amountMinor: abandonedRefund.owedMinor,
              status: abandonedRefund.status,
            },
          }
        : {}),
      order: {
        id: order.id,
        status: order.status,
        // The figure the row keeps, read back after the sync and the rollup wrote it.
        chargebackLostMinor: recordedLossMinor,
      },
    });
  } catch (error) {
    // A compare-and-set miss is this route's own 409: the row moved under the read and the
    // transaction that would have written the loss rolled back, so the sentence is true. Every arm
    // that misses on a status, stamp or refund clause raises the marker for that reason. Two arms
    // do not - the dispute record's absence and the log claim - and they stay loud through
    // next(error) with the reason recorded beside each throw: their cause is not the row moving, and
    // a sentence that offered "reload and act again" for them would be advice we cannot stand
    // behind.
    if (isChargebackCloseMovedOn(error)) {
      return sendApiError(res, 409, CHARGEBACK_CLOSE_MOVED_ON);
    }
    // A transaction the client cannot say committed or not keeps its 500: the conflict sentence
    // below claims nothing was written, which would be false on that arm. Asked before the
    // conflict arm rather than after it, because the same P2028 can also carry a conflict code, a
    // transient label or conflict prose - the three spellings that would otherwise reach it.
    if (isUncommittedAbort(error)) {
      return next(error);
    }
    // A write conflict is the other refusal this route can answer: the transaction was refused
    // before commit, so the sentence that says nothing was written is true here. It lives in the
    // copy module with every other money-screen refusal, so it is one sentence with one owner.
    if (isWriteConflict(error)) {
      return sendApiError(res, 409, MONEY_REFUSALS.chargebackCloseWriteConflict);
    }
    return next(error);
  }
};

/**
 * Bring a queued refund down to what the bank took, so the loss can be recorded against it.
 *
 * The close refuses a row whose queued refund is larger than the bank's figure, because recording the
 * loss cancels the whole refund and leaves the remainder owed to the buyer with nothing on the order
 * saying so. This is that remainder's own step, and it is a step rather than part of the close for a
 * reason the sweep decides: recording a loss kills the refund's payer (`chargebackLossAbsentWhere`,
 * applied by the sweep), so the refund has to come down to the figure the sweep will pay BEFORE
 * anything records the loss. The person then closes the row on the close's own action, once the two
 * figures agree.
 *
 * It writes one column and it prices that write on the state the person read: the figure, where the
 * figure came from, the refund's status and the dispute the loss is about all go in the where clause,
 * so a decision that landed between the read and this write matches nothing rather than overwriting
 * it. Nothing else is written - no loss, no status, no refunded amount - and the money still moves
 * where it always moved: the sweep, on its own rules.
 */
/**
 * A nullable column pinned to what the person's read saw, in both spellings a Mongo row can carry.
 *
 * A row that never had the column written has the field absent, not null, and `{ column: null }`
 * matches an explicit null and nothing else - the shape `order-refund-record.ts` already states for the
 * columns it pins. Written here once so the four terms of this claim cannot drift apart, and so a
 * clause that answers nothing on the population it is for is not the way a money guard is spelled.
 */
const pinnedNullable = (column: string, value: string | Date | null): Prisma.ordersWhereInput =>
  value === null
    ? { OR: [{ [column]: null }, { [column]: { isSet: false } }] }
    : { [column]: value };

export const reduceRefundToBankFigure = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ success: false, message: MONEY_REFUSALS.operatorOnlyAction });
    }

    const orderId = pathParam(req, "orderId");
    if (!orderId) {
      return next(new ValidationError("Order ID is required."));
    }
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return next(new NotFoundError("Invalid order ID format."));
    }

    // Same rule as the close: a person says what changed, and the sentence stays on the order.
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 5) {
      return sendApiError(
        res,
        400,
        "A reason is required: say what the bank took and what you checked, and it will be kept on the order.",
      );
    }

    const amountMinor = chargebackAmountMinorOf(req.body?.amountMinor);
    if (amountMinor === null || amountMinor <= 0) {
      return sendApiError(
        res,
        400,
        "The amount the bank took is required, in minor units (piastres), as a whole number above zero. Read it from the dispute in the payment provider.",
      );
    }

    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    if (!order || order.isDeleted) {
      return next(new NotFoundError("Order not found."));
    }
    if (!order.needsReconciliationAt || !isDisputeReconciliation(order)) {
      return sendApiError(
        res,
        409,
        "This order is not waiting on a lost chargeback, so there is no queued refund here to bring down to a bank's figure. Nothing was changed.",
      );
    }

    // The figure the person read, and the one they are bringing it down to. A refund already at or
    // below the bank's figure is the close's own row: there is nothing to reduce, and saying so is
    // better than a write that changes nothing and a notice about a change that did not happen.
    // The same predicate the panel offers the control on, so a row the screen does not offer it on
    // cannot be reduced through the route either.
    if (!refundReducibleByOperator(order)) {
      return sendApiError(
        res,
        409,
        "This refund is not one this action can bring down: it moves the queued figure and lets the sweep pay it, which is true of a pending or a manual refund. A refund a case holds is priced from the case's own decision, so its figure is changed by reopening the case and deciding the smaller one; a disputed or unverified refund reaches neither. Nothing was changed.",
      );
    }
    const queuedMinor = refundStillOwedMinor(order);
    if (queuedMinor <= amountMinor) {
      return sendApiError(
        res,
        409,
        `The refund queued on this order is ${formatEgp(queuedMinor / 100)} and the bank took ${formatEgp(amountMinor / 100)}, so there is nothing here to bring down. Record the loss on this row instead.`,
      );
    }

    const updated = await prisma.orders.updateMany({
      where: {
        id: order.id,
        // Every nullable term the decision was priced on, pinned in the shape the rest of the tree
        // states it: a Mongo row that never carried a column is ABSENT, and `{ column: null }` matches
        // an explicit null and nothing else - so a pin written the bare way matches nothing on exactly
        // the rows this control is for, and every press would answer "the refund moved" over a row that
        // did not move. `pinnedNullable` says both spellings, and the figure goes through the guard the
        // other claims use.
        AND: [
          sameNumberAsRead("refundOwedMinor", order.refundOwedMinor ?? null),
          pinnedNullable("refundStatus", order.refundStatus ?? null),
          pinnedNullable("refundOwedSource", order.refundOwedSource ?? null),
          pinnedNullable("chargebackDisputeId", order.chargebackDisputeId ?? null),
          // No loss recorded yet, which is what makes this a step before the close rather than after it.
          pinnedNullable("chargebackLostAt", order.chargebackLostAt ?? null),
        ],
      },
      data: {
        refundOwedMinor: amountMinor,
        // The figure is the person's, so the row records that - the same vocabulary the queue writes
        // when it prices a cap from the row ("cap") or from someone's decision ("person"). A figure
        // that cannot say where it came from is the shape this column exists to stop.
        refundOwedSource: "person",
        refundNote: `The queued refund was brought down to the bank's figure: ${formatEgp(amountMinor / 100)} of ${formatEgp(queuedMinor / 100)}, by admin ${req.user.id}. ${reason}`.slice(0, 500),
      },
    });
    if (updated.count === 0) {
      return sendApiError(
        res,
        409,
        "This order's refund moved while you were deciding - the figure, where it came from, its status or the dispute it belongs to is not what you read - so nothing was changed. Reload the row and read it again.",
      );
    }

    // After the write, best effort, for the close's own reasons: a change that has been made must not
    // be turned into an error by a notice, and a retry would find the figure already reduced.
    if (order.userId) {
      const reducedCopy = chargebackRefundReducedBuyerCopy(order.orderNumber);
      try {
        await prisma.notifications.create({
          data: {
            title: reducedCopy.title,
            message: reducedCopy.message,
            creatorId: order.userId,
            receiverId: order.userId,
            redirect_link: `/order/${order.id}`,
          },
        });
      } catch (error: any) {
        logger.warning(
          `Could not tell the buyer of order ${order.id} that the queued refund was brought down to the bank's figure: ${error?.message || error}`,
        );
      }
    }

    await writeAuditLog({
      actorType: "admin",
      actorId: req.user.id,
      shopId: order.shopId,
      action: "order.reconciliation_refund_reduced_to_bank_figure",
      targetType: "order",
      targetId: order.id,
      metadata: {
        fromMinor: queuedMinor,
        toMinor: amountMinor,
        refundStatus: order.refundStatus ?? null,
      },
      requestId: req.requestId ?? null,
    });

    logger.info(
      `Reconciliation brought the queued refund on order ${order.id} down to the bank's figure by admin ${req.user.id}: ${formatEgp(queuedMinor / 100)} to ${formatEgp(amountMinor / 100)}. Reason: ${reason.slice(0, 200)}`,
    );

    return res.status(200).json({
      success: true,
      message: `The queued refund is now ${formatEgp(amountMinor / 100)}. The sweep pays it on its own rules; record the loss once it has been paid.`,
      previousRefundOwedMinor: queuedMinor,
    });
  } catch (error) {
    return next(error);
  }
};
