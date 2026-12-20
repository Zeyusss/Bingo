import type { Prisma } from "@prisma/client";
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

export const HELP_PREVIEW_MAX = 200;
const HELP_PREVIEW_ELLIPSIS = "...";
const HELP_PREVIEW_TERMINATORS = [".", "?", "!"];
// How close to the cap a sentence end has to sit to be worth cutting to. Further
// back it drops the part of the complaint the seller acts on: in one real text the
// first sentence was the damage report and the second was "two messages
// unanswered, a refund asked for", so cutting at the first full stop handed the
// seller a complaint with the ask removed.
const HELP_PREVIEW_SENTENCE_WINDOW = 40;
// Punctuation left at the cut reads like a broken string rather than a cut:
// "yet,..." instead of "yet...". Trimmed with any space it leaves behind.
const HELP_PREVIEW_TRAILING = /[\s,;:\u2013\u2014-]+$/;

const trimmedCut = (value: string): string => value.replace(HELP_PREVIEW_TRAILING, "");

/**
 * The buyer's own words, shortened: a notification is a glance, not the case.
 *
 * The cut lands on a boundary, not at a character count. Cutting at 197 landed
 * inside a word for some buyer texts, and the notice then read as if the buyer
 * had stopped mid-sentence before the platform's own sentence began. One rule:
 * the last sentence end within HELP_PREVIEW_SENTENCE_WINDOW of the cap, else the
 * last word boundary. The ellipsis counts inside the 200, so the cap has not
 * moved.
 */
export const helpPreview = (text: string): string => {
  if (text.length <= HELP_PREVIEW_MAX) return text;
  const room = HELP_PREVIEW_MAX - HELP_PREVIEW_ELLIPSIS.length;
  const head = text.slice(0, room);
  // A full stop is absorbed by the ellipsis so the preview never ends "...."; a
  // question or an exclamation keeps its mark.
  for (let i = head.length - 1; i >= room - HELP_PREVIEW_SENTENCE_WINDOW; i -= 1) {
    const mark = head[i];
    const next = text[i + 1];
    if (HELP_PREVIEW_TERMINATORS.includes(mark) && (next === undefined || next === " ")) {
      const kept = mark === "." ? text.slice(0, i) : text.slice(0, i + 1);
      return `${trimmedCut(kept)}${HELP_PREVIEW_ELLIPSIS}`;
    }
  }
  const space = head.lastIndexOf(" ");
  // A single token with no space in it has no boundary to cut at; it keeps the cap.
  return `${trimmedCut(text.slice(0, space > 0 ? space : room))}${HELP_PREVIEW_ELLIPSIS}`;
};

/**
 * How long a help request may sit with no sellerNotifiedAt before the sweep
 * retries it. Long enough that the first attempt is certainly finished (it runs
 * inside the create request), short enough that a seller does not lose most of
 * their 48 hours to a failed write.
 */
export const HELP_NOTIFY_RETRY_AFTER_MS = 10 * 60 * 1000;

/**
 * How far back the sweep reaches: the same window the notice promises. A request
 * whose window has closed is not a request telling the seller anything still
 * changes, and it is what an already-open case is too.
 */
export const HELP_NOTIFY_WINDOW_MS = CASE_UNLOCK_HOURS * 60 * 60 * 1000;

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
  // A floor as well as a ceiling. The notice asks the seller to answer within
  // CASE_UNLOCK_HOURS, and past that window the buyer can already open a case:
  // telling the seller to answer in 48 hours then is a promise the product
  // cannot keep, and it made an ancient row indistinguishable from a fresh
  // failure - which is what turned a few retries into a starved queue.
  createdAt: {
    lte: new Date(now.getTime() - olderThanMs),
    gte: new Date(now.getTime() - HELP_NOTIFY_WINDOW_MS),
  },
  AND: [
    unset("sellerNotifiedAt"),
    // Nobody to tell: a terminal answer, so the row stops coming back.
    unset("sellerNotifyAbandonedAt"),
    // A case is already open on this request, so there is nothing left for the
    // seller to answer inside the window.
    unset("caseOpenedAt"),
  ],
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
 * out ("could not be taken; running anyway"), and the sweep does not rely on
 * node-cron's overlap setting either - scheduleJob turns noOverlap on by default,
 * but that only skips a tick inside one process, and a second replica runs its
 * own copy - so two sweeps reading the same unstamped request is normal. Both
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
  // The same bounds as the read that found the row, so a request that left the
  // window since that read loses the claim instead of being notified.
  createdAt: {
    lte: new Date(now.getTime() - olderThanMs),
    gte: new Date(now.getTime() - HELP_NOTIFY_WINDOW_MS),
  },
  AND: [
    unset("sellerNotifiedAt"),
    unset("sellerNotifyAbandonedAt"),
    unset("caseOpenedAt"),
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
  if (!shop?.sellerId) {
    // Nobody to tell, and no sweep will change that: a shop with no seller row
    // does not grow one because the job ran again. Leaving the request unstamped
    // put it back in the next batch, and twenty-five of them filled the batch
    // forever - every request created after them was never notified, which is the
    // failure this sweep exists to fix, made permanent by the sweep itself.
    //
    // So the no-seller answer is written down: one document update, atomic on its
    // own, and the read above stops selecting the row. The lease is cleared in
    // the same write, so a sweep that dies between the claim and here leaves no
    // claim behind either.
    await client.help_requests.update({
      where: { id: input.helpRequestId },
      data: { sellerNotifyAbandonedAt: new Date(), sellerNotifyLeaseUntil: null },
    });
    return null;
  }

  return client.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.notifications.create({
      data: {
        title: "A buyer needs help with an order",
        message: helpNotificationBody(input),
        creatorId: input.userId,
        receiverId: shop.sellerId,
        // Where the seller can answer it (row 484): the notice used to point at
        // the order list, which had no answer on it anywhere.
        redirect_link: "/dashboard/help-requests",
      },
    });
    return tx.help_requests.update({
      where: { id: input.helpRequestId },
      // The stamp ends the claim in the same transaction that made it true.
      data: { sellerNotifiedAt: new Date(), sellerNotifyLeaseUntil: null },
    });
  });
}
