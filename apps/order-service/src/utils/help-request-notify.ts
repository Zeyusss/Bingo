// Telling a seller that a buyer asked for help, in one place.
//
// Two callers need it: the route that creates the request, and the sweep that
// retries a request the seller was never told about (row 359). One copy of the
// wording and one copy of the two writes, so the retry cannot send a different
// message than the first attempt would have.
import { unset } from "@packages/libs/mongo/unset";
import { CASE_UNLOCK_HOURS } from "./case-rules";

/** How a claim reads in a notification, so the seller knows what to look at. */
export const HELP_TYPE_LABELS: Record<string, string> = {
  not_received: "the parcel never arrived",
  damaged: "it arrived damaged",
  not_as_described: "it is not as described",
  other: "something else is wrong",
};

/** The buyer's own words, shortened: a notification is a glance, not the case. */
export const helpPreview = (text: string): string =>
  text.length <= 200 ? text : `${text.slice(0, 197)}...`;

/**
 * How long a help request may sit with no sellerNotifiedAt before the sweep
 * retries it. Long enough that the first attempt is certainly finished (it runs
 * inside the create request), short enough that a seller does not lose most of
 * their 48 hours to a failed write.
 */
export const HELP_NOTIFY_RETRY_AFTER_MS = 10 * 60 * 1000;

/**
 * The help requests the seller was never told about.
 *
 * On Mongo an unwritten optional field is absent, not null, so the stamp is
 * matched through unset() in an AND list: a plain `sellerNotifiedAt: null`
 * matches no row written without it, which is every failed notification. The age
 * bound keeps the sweep off a request whose first attempt is still running.
 */
export const unnotifiedHelpRequestWhere = (
  now: Date,
  olderThanMs: number = HELP_NOTIFY_RETRY_AFTER_MS,
) => ({
  createdAt: { lte: new Date(now.getTime() - olderThanMs) },
  AND: [unset("sellerNotifiedAt")],
});

/**
 * How long a claim on a request lasts. Long enough for the shop lookup, the
 * notification and the stamp; short enough that a sweep killed mid-notify gives
 * the next one a chance within the same hour.
 */
export const HELP_NOTIFY_LEASE_MS = 10 * 60 * 1000;

export const helpRequestLeaseUntil = (now: Date): Date =>
  new Date(now.getTime() + HELP_NOTIFY_LEASE_MS);

/**
 * The claim a sweep takes on one request before it notifies the seller.
 *
 * The cron lock cannot carry this: acquireCronLock returns true when Redis times
 * out ("could not be taken; running anyway"), and no job sets node-cron's
 * noOverlap, so two sweeps reading the same unstamped request is normal. Both
 * would notify and both would stamp, and the seller would read it twice. The
 * claim is the write only one of them can win - the same shape as the cart
 * reminder's claimableCartWhere, and the same conditions as the read that found
 * the row, so a request stamped since that read loses the claim.
 */
export const claimableHelpRequestWhere = (
  id: string,
  now: Date,
  olderThanMs: number = HELP_NOTIFY_RETRY_AFTER_MS,
) => ({
  id,
  createdAt: { lte: new Date(now.getTime() - olderThanMs) },
  AND: [
    unset("sellerNotifiedAt"),
    { OR: [{ sellerNotifyLeaseUntil: { lt: now } }, ...unset("sellerNotifyLeaseUntil").OR] },
  ],
});

export const helpNotificationBody = (input: {
  orderId: string;
  type: string;
  text: string;
}): string =>
  `Order ${input.orderId}: ${HELP_TYPE_LABELS[input.type] ?? "a problem was reported"}. ` +
  `"${helpPreview(input.text)}" Answer within ${CASE_UNLOCK_HOURS} hours, or the buyer can open a case.`;

export interface HelpRequestToNotify {
  helpRequestId: string;
  orderId: string;
  shopId: string;
  type: string;
  text: string;
  userId: string;
}

/**
 * Send the seller the notice and stamp the request, in one transaction.
 *
 * sellerNotifiedAt means "the seller was told", so the notice and the stamp are
 * one write: a stamp that fails takes the notification with it, and a notice that
 * fails leaves the stamp unwritten for the sweep to retry. Returns the stamped
 * row, or null when there is nobody to tell (the shop has no seller).
 */
export async function notifySellerOfHelpRequest(
  client: any,
  input: HelpRequestToNotify,
): Promise<any | null> {
  const shop = await client.shops.findUnique({
    where: { id: input.shopId },
    select: { sellerId: true },
  });
  if (!shop?.sellerId) return null;

  return client.$transaction(async (tx: any) => {
    await tx.notifications.create({
      data: {
        title: "A buyer needs help with an order",
        message: helpNotificationBody(input),
        creatorId: input.userId,
        receiverId: shop.sellerId,
        redirect_link: "/dashboard/orders",
      },
    });
    return tx.help_requests.update({
      where: { id: input.helpRequestId },
      // The stamp ends the claim in the same transaction that made it true.
      data: { sellerNotifiedAt: new Date(), sellerNotifyLeaseUntil: null },
    });
  });
}
