// What the two sides of a withdrawal hear, and what a notice may not say.
//
// Nothing in this service pushes a withdrawal to anybody: the admin works a queue and the
// seller watches their own page. These notices are the only thing that tells either side that
// something happened, so the one thing they may not do is promise a time. No job sends money -
// an admin transfers by hand and records what the rail paid - so "the money arrives within
// three working days" would be a date nothing in the product can keep, and the seller would
// read it as a promise from the platform. What a notice can say is what happened, and where
// the request will show the rest.
//
// The copy is built by pure functions so it can be read and tested without a database, and the
// writes are best effort in the shape every other notice here uses: a failure is logged and
// never undoes the decision it describes. The row is the record; a notice is how someone
// hears about it.
import prisma from "@packages/libs/prisma";
import { formatEgp } from "@packages/utils/currency";
import { SETTLEMENT_NOT_SCHEDULED } from "@packages/utils/seller-withdrawal";
import { adminRecipient } from "@packages/libs/notify/admins";
import type { WithdrawalAction } from "@packages/utils/seller-withdrawal-decision";

export type WithdrawalNotice = { title: string; message: string };

/** The one thing a notice needs from the logger, so a caller can pass the service's own. */
export interface WithdrawalNoticeLogger {
  error: (message: string) => unknown;
}

/** Minor units as the sentence reads them, through the formatter the rest of the money uses. */
const amountOf = (amountMinor: unknown): string =>
  formatEgp(Math.round(Number(amountMinor) || 0) / 100);

/** The destination as a person reads it: the masked line the request stored. */
const destinationOf = (row: { methodMasked?: unknown; methodType?: unknown }): string => {
  const masked = String(row.methodMasked ?? "").trim();
  if (masked) return masked;
  const type = String(row.methodType ?? "").trim();
  return type ? type.replace(/_/g, " ") : "the account on the request";
};

export type WithdrawalRequestNoticeInput = {
  amountMinor: number;
  masked: string;
  shopName?: string | null;
  sellerName?: string | null;
};

/**
 * The admin's notice for a request that has just been written.
 *
 * It says nothing has been sent, because that is the fact an admin needs first: the request is
 * a claim on a balance, not money in flight, and the queue is where it is decided.
 */
export const withdrawalRequestNotice = (
  input: WithdrawalRequestNoticeInput,
): WithdrawalNotice => {
  const shop = String(input.shopName ?? "").trim();
  const seller = String(input.sellerName ?? "").trim();
  // Both names when they differ, because a shop name alone does not tell an admin which
  // person they are paying, and the seller's own name is what the account name is checked
  // against. A shop named after its seller would read as the same word twice.
  const who =
    shop && seller && shop !== seller
      ? `${shop} (${seller})`
      : shop || seller || "A seller";
  return {
    title: "A seller asked to be paid",
    message:
      `${who} asked for ${amountOf(input.amountMinor)} to ${input.masked}. Nothing has been ` +
      "sent: it waits in Seller withdrawals for an approval or a decline.",
  };
};

export type WithdrawalDecisionNoticeInput = {
  action: WithdrawalAction;
  amountMinor: number;
  masked: string;
  note?: string | null;
  settledMinor?: number | null;
  payoutReference?: string | null;
  /** What the approval stored: a channel window, or that nothing is scheduled yet. */
  settlementExpectation?: string | null;
};

/**
 * The sentence an approval carries, said in the notice the way the page says it.
 *
 * The unscheduled answer is stored and printed verbatim on the seller's own row, so it is
 * printed verbatim here too - one sentence, one place it can drift from. A channel window is
 * the rail's property, not a date the platform chose, so the notice says where its clock
 * starts: when the transfer is sent. It never turns a window into a delivery date, and it never
 * describes how the transfer is made: that the platform moves the money by hand is our process,
 * not something the seller can act on, and telling somebody waiting for money that a person will
 * do it manually at some point is a worse thing to read than the window itself.
 */
const expectationLine = (expectation: unknown): string => {
  const value = String(expectation ?? "").trim();
  if (!value) return "";
  if (value === SETTLEMENT_NOT_SCHEDULED) return value;
  return `The channel's own time counts from when the transfer is sent: ${value}.`;
};

/**
 * The seller's notice for a decision, or null for an action the seller takes themselves.
 *
 * Approving does not promise a time: the transfer is made by hand and the page is where it
 * will show as paid. Paying reports what the rail actually paid, not what was asked for,
 * because that figure is what left and what the ledger recorded.
 *
 * The fail notice names the rail's reason and says nothing about where the money is. A failed
 * request only stops holding back the balance - nothing is credited - so available comes back
 * whole only if nothing else took it down first or since, and a notification stays in the
 * seller's list long after the moment the sentence was true. The reason is the part the seller
 * acts on, and it is required by the decision rule, so the message cannot end on a bare label.
 */
export const withdrawalDecisionNotice = (
  input: WithdrawalDecisionNoticeInput,
): WithdrawalNotice | null => {
  const amount = amountOf(input.amountMinor);
  const masked = input.masked;
  const note = String(input.note ?? "").trim();
  switch (input.action) {
    case "approve": {
      const expectation = expectationLine(input.settlementExpectation);
      return {
        title: "Your withdrawal was approved",
        message:
          `Your request for ${amount} to ${masked} was approved. ${expectation} The request ` +
          "shows as paid on your withdrawals page once the transfer has been sent and recorded.",
      };
    }
    case "decline":
      return {
        title: "Your withdrawal was declined",
        message: `Your request for ${amount} to ${masked} was declined. ${note}`,
      };
    case "pay": {
      const reference = String(input.payoutReference ?? "").trim();
      return {
        title: "Your withdrawal was paid",
        message:
          `${amountOf(input.settledMinor)} was sent to ${masked} and recorded against your ` +
          `request.${reference ? ` The rail's reference is ${reference}.` : ""}`,
      };
    }
    case "fail":
      return {
        title: "Your payout did not arrive",
        message:
          `Your approved payout of ${amount} to ${masked} came back from the rail. ` +
          `The rail's reason: ${note}`,
      };
    default:
      // The seller's own cancel, and anything added later: a notice about an action the
      // reader took themselves is noise, and the page already says what happened.
      return null;
  }
};

/**
 * Tell an admin that a shop asked to be paid.
 *
 * The recipient comes from `adminRecipient`, the same rule every admin alert uses: the oldest
 * admin who can still act, not whichever admin document Mongo returns first. One row, not one
 * per admin, because the admin notification list already unions every admin's rows.
 */
export const notifyAdminsOfWithdrawalRequest = async (
  row: {
    shopId?: unknown;
    sellerId?: unknown;
    amountMinor?: unknown;
    methodMasked?: unknown;
    methodType?: unknown;
  },
  logger: WithdrawalNoticeLogger,
  db: any = prisma,
): Promise<boolean> => {
  try {
    const admin = await adminRecipient(logger, db);
    if (!admin?.id) return false;

    // The two names are read for the sentence, and neither is worth failing a notice over: a
    // request from a shop that cannot be read still has an amount and a destination.
    const [shop, seller] = await Promise.all([
      db.shops
        .findUnique({ where: { id: String(row.shopId) }, select: { name: true } })
        .catch(() => null),
      db.sellers
        .findUnique({ where: { id: String(row.sellerId) }, select: { name: true } })
        .catch(() => null),
    ]);

    const notice = withdrawalRequestNotice({
      amountMinor: Number(row.amountMinor),
      masked: destinationOf(row),
      shopName: shop?.name ?? null,
      sellerName: seller?.name ?? null,
    });
    await db.notifications.create({
      data: {
        title: notice.title,
        message: notice.message,
        creatorId: String(admin.id),
        receiverId: String(admin.id),
        // The queue, not the request: it is the screen the admin acts on, and a request that
        // has since been cancelled or decided is not in it, so the link lands on the state as
        // it is rather than on a row that may no longer be waiting.
        redirect_link: "/dashboard/withdrawals",
      },
    });
    return true;
  } catch (error: any) {
    logger.error(
      `Could not tell an admin that shop ${String(row.shopId)} asked to be paid: ${error?.message || error}`,
    );
    return false;
  }
};

/**
 * Tell the seller what was decided about their own request.
 *
 * Best effort like every other notice: the decision is already written by the time this runs,
 * and a notice that cannot be written must not turn a recorded decision into an error an admin
 * would retry.
 */
export const notifySellerOfWithdrawalDecision = async (
  row: {
    id?: unknown;
    sellerId?: unknown;
    amountMinor?: unknown;
    methodMasked?: unknown;
    methodType?: unknown;
    decisionNote?: unknown;
    settledMinor?: unknown;
    payoutReference?: unknown;
    settlementExpectation?: unknown;
  },
  action: WithdrawalAction,
  logger: WithdrawalNoticeLogger,
  db: any = prisma,
): Promise<boolean> => {
  const notice = withdrawalDecisionNotice({
    action,
    amountMinor: Number(row.amountMinor),
    masked: destinationOf(row),
    note: (row.decisionNote as string | null | undefined) ?? null,
    settledMinor: row.settledMinor as number | null | undefined,
    payoutReference: (row.payoutReference as string | null | undefined) ?? null,
    settlementExpectation: (row.settlementExpectation as string | null | undefined) ?? null,
  });
  if (!notice) return false;
  try {
    await db.notifications.create({
      data: {
        title: notice.title,
        message: notice.message,
        creatorId: String(row.sellerId),
        receiverId: String(row.sellerId),
        redirect_link: "/dashboard/withdrawals",
      },
    });
    return true;
  } catch (error: any) {
    logger.error(
      `Could not tell seller ${String(row.sellerId)} about withdrawal ${String(row.id ?? "")}: ${error?.message || error}`,
    );
    return false;
  }
};
