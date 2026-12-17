// The one notification a refund that needs a person sends to the admins, in one place.
//
// It used to live as a closure inside the pending-refund sweep, because the sweep was
// the only thing that ever sent it. A case decision can leave money owed too - it
// writes the order's "manual_pending" state when the provider answers that a person has
// to move the money - and it told the buyer and the seller but nobody who could pay it,
// so the refund waited until somebody happened to open the queue. The fix is to send
// the same notification from the decision, which is only possible if the sentence lives
// somewhere both callers can reach.
//
// The buyer's side of this needed no lift: the decision already tells the buyer, in the
// copy module's own manual words, at the moment it decides.
//
// Nothing here decides anything: the caller decides, and this sends.

import { adminRecipient } from "@packages/libs/notify/admins";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { manualRefundNoticeClaimWhere } from "./case-order-filters";
// The buyer's sentence and title for a reinstated refund live in the shared copy module, beside the
// manual-refund promise they are built on, so this notice and any screen that prints the same money
// read one definition. Imported for this module's own use and re-exported because this is the module
// a caller looks in for it: `export ... from` alone would leave both names undefined here.
import { REINSTATED_REFUND_TITLE, reinstatedRefundSentence } from "@packages/utils/refund-copy";
import { handPayoutRecordedCopy } from "./buyer-refund-copy";

export { REINSTATED_REFUND_TITLE, reinstatedRefundSentence };

type NotifyClient = {
  notifications: { create: (args: any) => Promise<any> };
};

type NotifyLogger = {
  info: (message: string) => void;
  warning?: (message: string) => void;
  error: (message: string) => void;
};

/** The admin sentence for a refund a person has to settle. */
export const notifyAdminRefundNeedsManual = async (args: {
  db: NotifyClient;
  logger: NotifyLogger;
  orderId: string;
  /**
   * The escalation this notification is, named by its caller.
   *
   * It used to be one hard-coded title for every caller - "Cancelled order refund needs
   * manual settling" - while one of the bodies said nothing may be settled by hand yet.
   * An operator reads the title in a list and the body only if they open it, so the one
   * notification whose whole point is "do not settle this by hand" arrived under a title
   * telling them to. One function with a title is one place to change when wording moves;
   * a second notifier for the exception would be two.
   */
  title: string;
  message: string;
  tag: string;
}): Promise<void> => {
  const { db, logger, orderId, title, message, tag } = args;
  try {
    // Through the injected client: the recipient has to be resolved against the same
    // one the caller writes with.
    const adminUser = await adminRecipient(logger as any, db as any);
    if (!adminUser) {
      logger.warning?.(
        `[${tag}] Order ${orderId}: its refund needs manual settling, but no admin account exists to tell. Nothing was written, and the buyer was told the team has been told.`,
      );
      return;
    }
    await db.notifications.create({
      data: {
        title,
        message,
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        redirect_link: `/dashboard/orders`,
      },
    });
    logger.info(`[${tag}] Order ${orderId}: told admin ${adminUser.id} that its refund needs manual settling.`);
  } catch (notifyError) {
    logger.error(`[${tag}] Failed to notify admin about unsettled refund for order ${orderId}: ${notifyError}`);
  }
};

/**
 * The two titles this outcome has, because it has two outcomes.
 *
 * The failure record writes `refused ? "failed" : "unverified"`: on `failed` the provider answered
 * and no money moved, on `unverified` the call threw and nothing is known. One title saying the
 * outcome is unknown would be false on the first, and one saying it needs settling would be wrong
 * on the second - which is the defect this file already fixed once for the hand-refund notice.
 */
export const REFUND_OUTCOME_TITLES = {
  failed: "The provider refused the refund",
  // A provider that was never asked is not a provider that said no. The refund state is `failed` for
  // both, because nothing moved either way, but the title an admin reads has to say which one it
  // was: one is fixed by setting the provider up, the other by asking them.
  not_sent: "The refund was never sent",
  unverified: "The provider could not be read",
} as const;

export type RefundOutcomeArm = keyof typeof REFUND_OUTCOME_TITLES;

/** What each arm means for the next step, said plainly and without promising a retry. */
export const refundOutcomeBody = (
  arm: RefundOutcomeArm,
  message: string,
  orderId: string,
  caseType?: string | null,
): string => {
  // The case names itself the way the queue names it - order, then type - because the queue has no
  // id column and an order can carry more than one case.
  const which = caseType ? `the ${caseType.replace(/_/g, " ")} case for order ${orderId}` : `the case for order ${orderId}`;
  return arm === "failed"
    ? `The provider refused the refund on ${which}: ${message} Deciding the case again asks for the same refund and gets the same answer, so a person has to send it.`
    : arm === "not_sent"
      ? `Nothing was asked of the payment provider for ${which}, because it is not set up: ${message} No money moved, and deciding the case again would ask nobody again, so a person has to send this refund.`
      : `The refund on ${which} could not be confirmed: ${message} The case can be decided again, and nothing counts as refunded until the provider confirms it.`;
};

/**
 * Tell the admins that a case's refund attempt ended without a confirmed payout.
 *
 * The case's own stamp is claimed by the caller, inside the transaction that records the outcome,
 * so a retry or a replay of the same attempt says nothing twice. This sends, and logs a failure
 * rather than throwing: the record of the outcome has already committed and is the thing that must
 * not be lost.
 */
export const notifyAdminsRefundOutcomeUnconfirmed = async (args: {
  db: NotifyClient;
  caseId: string;
  orderId: string;
  /** The case's own type, so two cases on one order read as two rows rather than one. */
  caseType?: string | null;
  arm: RefundOutcomeArm;
  message: string;
}): Promise<void> => {
  const { db, caseId, orderId, caseType, arm, message } = args;
  // Its own logger, for the same reason the buyer notice has one: a logger argument is a way for a
  // caller to drop the report of a failure that exists to be seen.
  const logger = createLogger("case-refund-outcome");
  const tag = "case-refund-outcome";
  try {
    const adminUser = await adminRecipient(logger as any, db as any);
    if (!adminUser) {
      logger.warning?.(`[${tag}] Case ${caseId} on order ${orderId}: its refund outcome needs a person, but no admin account exists to tell.`);
      return;
    }
    await db.notifications.create({
      data: {
        title: REFUND_OUTCOME_TITLES[arm],
        message: refundOutcomeBody(arm, message, orderId, caseType),
        creatorId: adminUser.id,
        receiverId: adminUser.id,
        // The case queue, not the orders list: the case is the only surface that shows this
        // outcome, and a link that lands an admin on orders sends them looking for it. The
        // sentence names the order so the row is findable once they are there.
        redirect_link: "/dashboard/cases",
      },
    });
    logger.info(`[${tag}] Case ${caseId} on order ${orderId}: told admin ${adminUser.id} that the refund outcome is "${arm}".`);
  } catch (notifyError) {
    logger.error(`[${tag}] Failed to tell an admin about the refund outcome on case ${caseId} (order ${orderId}): ${notifyError}`);
  }
};

/**
 * Tell the buyer the hand payout on their case was recorded.
 *
 * This is the notice the manual copy promised and nothing sent. settleManualRefund writes the
 * settlement, the case status and the order's log, and the only buyer notice on that route was the
 * decision's, which fires before any money moves - so a buyer was told a decision was made and
 * never told the money arrived.
 *
 * Sent from the same call, after the transaction that records the payout commits: no queue and no
 * job, because a notice dispatched separately is a notice that can be lost while the write stands.
 *
 * It needs no claim of its own against a second send: the settle's own gate refuses a case that is
 * no longer `manual_pending`, so a second call never reaches this line, and a retry inside that
 * function re-runs the transaction rather than the notice.
 *
 * It does need the trace, which is a different fact from the claim. The settle stores the payout; a
 * notice attempted and a notice sent look the same from the outside, so a buyer who was never told
 * left nothing behind but a log line. `orders.handPayoutNotifiedAt` is that second fact, and it is
 * written after the notice is created rather than claimed before it: a claim would say "the buyer
 * was told" on the row where the write failed, which is the false record this stamp exists to
 * prevent. An order with the payout and no stamp is the buyer nobody told.
 *
 * Best effort, like every notice in this file: the money and the case are already recorded when this
 * runs, so a notice that cannot be written is logged rather than raised at an admin who would then
 * pay the buyer a second time.
 */
export const notifyBuyerHandPayoutRecorded = async (args: {
  db: NotifyClient & { orders: { updateMany: (args: any) => Promise<any> } };
  orderId: string;
  userId: string | null | undefined;
  amountMinor: number;
  now: Date;
}): Promise<boolean> => {
  const { db, orderId, userId, amountMinor, now } = args;
  const logger = createLogger("hand-payout-recorded");
  if (!userId) {
    // The quiet path is the one that leaves a buyer untold, so it is the one that must leave a
    // trace: the row says the payout was recorded and nobody was sent the sentence.
    logger.warning(`[hand-payout-recorded] Order ${orderId}: the hand payout was recorded but the order carries no buyer, so the notice was not sent.`);
    return false;
  }
  const { title, message } = handPayoutRecordedCopy({ amountMinor });
  try {
    await db.notifications.create({
      data: {
        title,
        message,
        creatorId: String(userId),
        receiverId: String(userId),
        redirect_link: `/order/${orderId}`,
      },
    });
    logger.info(`[hand-payout-recorded] Order ${orderId}: told buyer ${userId} that the hand payout was recorded.`);
  } catch (notifyError) {
    logger.error(`[hand-payout-recorded] Failed to tell buyer ${userId} that the hand payout on order ${orderId} was recorded: ${notifyError}`);
    return false;
  }
  // After the notice, and in its own guard: the buyer has been told at this point, so a stamp that
  // cannot be written is a missing record rather than a failed notice, and the two must not be
  // reported as one thing.
  try {
    await db.orders.updateMany({ where: { id: orderId }, data: { handPayoutNotifiedAt: now } });
  } catch (stampError) {
    logger.error(`[hand-payout-recorded] Order ${orderId}: the buyer was told the hand payout was recorded, but the order could not be stamped with it: ${stampError}`);
  }
  return true;
};

/**
 * Tell the buyer their refund was handed back, at most once per entry into manual_pending.
 *
 * The stamp is the same one the decision path claims (case-decision.ts:2482): a redelivery of the
 * reinstatement finds refundNotifiedAt set and says nothing. Returns true when this call sent it.
 */
export const notifyBuyerRefundReinstated = async (args: {
  db: NotifyClient & { orders: { updateMany: (args: any) => Promise<any> } };
  orderId: string;
  userId: string | null | undefined;
  amountMinor: number;
  now: Date;
}): Promise<boolean> => {
  const { db, orderId, userId, amountMinor, now } = args;
  // The module's own logger rather than one the caller passes: a logger parameter every caller
  // omits is a parameter the next caller omits too, and the failure this line reports - a buyer
  // who was never told - would then be reported to nobody. There is no quiet path here.
  const logger = createLogger("reinstated-refund");
  if (!userId) {
    // A quiet return here would be the one path in this file that leaves no trace, and what it
    // hides is a buyer who was never told: the row says the refund was reinstated and nobody was
    // sent the sentence. The notice is best-effort, the record of it not being sent is not.
    logger.warning(`[reinstated-refund] Order ${orderId}: the refund was reinstated but the order carries no buyer, so the notice was not sent.`);
    return false;
  }
  try {
    const claimed = await db.orders.updateMany({
      where: manualRefundNoticeClaimWhere(orderId),
      data: { refundNotifiedAt: now },
    });
    if (claimed?.count !== 1) return false;
    await db.notifications.create({
      data: {
        title: REINSTATED_REFUND_TITLE,
        message: reinstatedRefundSentence(amountMinor),
        creatorId: String(userId),
        receiverId: String(userId),
        redirect_link: `/order/${orderId}`,
      },
    });
    logger.info(`[reinstated-refund] Order ${orderId}: told buyer ${userId} that the refund the bank's reversal took back is owed to them again.`);
    return true;
  } catch (notifyError) {
    logger.error(`[reinstated-refund] Failed to tell buyer ${userId ?? "unknown"} about the reinstated refund on order ${orderId}: ${notifyError}`);
    return false;
  }
};
