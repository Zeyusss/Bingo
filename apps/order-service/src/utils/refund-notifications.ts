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
