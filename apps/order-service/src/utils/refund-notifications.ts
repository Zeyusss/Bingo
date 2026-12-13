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

// The buyer's sentence and title for a reinstated refund live in the shared copy module, beside the
// manual-refund promise they are built on, so this notice and any screen that prints the same money
// read one definition. Imported for this module's own use and re-exported because this is the module
// a caller looks in for it: `export ... from` alone would leave both names undefined here.
import { REINSTATED_REFUND_TITLE, reinstatedRefundSentence } from "@packages/utils/refund-copy";
export { REINSTATED_REFUND_TITLE, reinstatedRefundSentence };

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
