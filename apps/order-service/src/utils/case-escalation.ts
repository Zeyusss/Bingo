// A case that needs a person is handed to one, and the hand-off happens once.
//
// Two ways a case gets here. Its seller clock ran out without an answer, which is
// what the sweep used to settle with an automatic full refund. Or the seller
// answered and the case left awaiting_seller, which is the status the sweep's
// due-seller pass reads - so an answered case would otherwise sit at open with
// nobody told, waiting for an admin who does not know it exists.
//
// The claim is a lease, not a stamp written after the notice. A give-back is most
// likely to fail exactly when the notice failed, being the same database, and that
// leaves the case stamped, unnoticed, and skipped by the sweep forever with
// nothing to repair it. A lease that expires duplicates a notice after a crash,
// and a duplicate is recoverable while silence is not.
import { adminRecipient } from "@packages/libs/notify/admins";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { unset } from "@packages/libs/mongo/unset";

const logger = createLogger("order-service");

/** Ten minutes: long enough to cover a slow write, short enough to retry soon. */
export const ESCALATION_LEASE_MS = 10 * 60 * 1000;

export const escalationLeaseUntil = (now: Date) => new Date(now.getTime() + ESCALATION_LEASE_MS);

/**
 * The cases a run may escalate: not yet handed to a person, and not inside
 * somebody else's lease.
 *
 * Both columns are optional and absent on every row written before they existed,
 * so both tests go through unset() - a plain null matches nothing on Mongo.
 */
export const escalationClaimWhere = (caseId: string, now: Date) => ({
  id: caseId,
  AND: [
    unset("escalatedAt"),
    {
      OR: [
        ...unset("escalationLeaseUntil").OR,
        { escalationLeaseUntil: { lte: now } },
      ],
    },
  ],
});

export type EscalationKind = "seller_clock_expired" | "seller_answered";

export type EscalationResult =
  | { ok: true }
  | { ok: false; reason: string; message: string };

const notice = (kind: EscalationKind, orderCase: any) =>
  kind === "seller_answered"
    ? {
        title: "A seller answered, and the case needs you",
        message:
          `The seller answered on order ${orderCase.orderId} (case ${orderCase.id}), so the case is no longer waiting on them. ` +
          `Nothing is decided and no money has moved: read what passed between the buyer and the seller and decide it.`,
      }
    : {
        title: "A case needs a decision",
        message:
          // Not "without an answer": an answer can land between the sweep reading
          // its page and this case's turn, and a sentence that says the seller was
          // silent would then be false by seconds. The clock did run out, the case
          // is in front of the admin, and any answer is on the case to read.
          `Order ${orderCase.orderId} (case ${orderCase.id}) reached the end of the seller's 48 hours. ` +
          `Nothing has been refunded and nothing is decided: read what passed between the buyer and the seller and decide it.`,
      };

export const escalateCaseToAdmin = async (input: {
  db: any;
  orderCase: any;
  now: Date;
  runId: string;
  kind?: EscalationKind;
}): Promise<EscalationResult> => {
  const { db, orderCase, now, runId } = input;
  const kind: EscalationKind = input.kind ?? "seller_clock_expired";
  const lease = escalationLeaseUntil(now);

  // The lease is the claim: two runs cannot both hold it, and the one that loses
  // writes nothing and tells nobody.
  const claimed = await db.order_cases.updateMany({
    where: escalationClaimWhere(orderCase.id, now),
    data: { escalationLeaseUntil: lease },
  });
  if (claimed?.count !== 1) {
    return {
      ok: false,
      reason: "already_escalated",
      message: "this case has already been handed to an admin, or another run holds it",
    };
  }

  try {
    // The admin is resolved through the same helper the lifecycle alerts use, so
    // there is one answer to "which admin" across the codebase. No admin account
    // is a real refusal: the lease runs out and the next run tries again.
    const admin = await adminRecipient(logger, db);
    if (!admin?.id) {
      return { ok: false, reason: "no_admin", message: "no admin account to escalate to" };
    }

    const { title, message } = notice(kind, orderCase);
    await db.notifications.create({
      data: {
        title,
        message,
        creatorId: String(admin.id),
        receiverId: String(admin.id),
        // There is no admin screen for a single case yet, so the link goes where an
        // admin can look the order up. The ids are in the sentence because the link
        // cannot carry them.
        redirect_link: "/dashboard/orders",
      },
    });

    // The case's own record, and the only place the clock and the reason live
    // together. Status is untouched: what changed is that a person owns it now.
    await db.case_events.create({
      data: {
        caseId: orderCase.id,
        at: now,
        actorType: "system",
        kind: "escalated",
        fromStatus: orderCase.status ?? null,
        toStatus: orderCase.status ?? null,
        reasonCode: kind,
        note: `sweep run ${runId}: ${kind === "seller_answered" ? "the seller answered and an admin decides" : "the seller's clock ran out and an admin decides"}`,
      },
    });

    // The stamp is written last, and only by the run still holding the lease. A
    // crash between the notice and this line leaves the lease to expire and the
    // admin to hear it twice, which is the direction that loses nothing.
    const stamped = await db.order_cases.updateMany({
      where: { id: orderCase.id, escalationLeaseUntil: lease },
      data: { escalatedAt: now, escalatedReason: kind, escalationLeaseUntil: null },
    });
    if (stamped?.count !== 1) {
      logger.warning(
        `[case-sweep] run ${runId} told an admin about ${orderCase.id} and lost its lease before the stamp; the next run may tell them again.`,
      );
    }
  } catch (error: any) {
    // The lease is left where it is: it runs out on its own and the next run
    // tries again. Nothing is marked as escalated, so nothing is skipped.
    return { ok: false, reason: "escalation_failed", message: String(error?.message || error) };
  }

  return { ok: true };
};
