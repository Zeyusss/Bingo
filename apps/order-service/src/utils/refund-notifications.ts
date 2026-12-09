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
  message: string;
  tag: string;
}): Promise<void> => {
  const { db, logger, orderId, message, tag } = args;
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
        title: "Cancelled order refund needs manual settling",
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
