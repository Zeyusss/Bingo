// A case that needs a person is handed to one, once per round of the seller's
// clock.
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
//
// The stamp is per round, not per case. A case can need a person more than once: an
// admin who chases a seller again starts a fresh 48 hours, and a seller who answers
// after the clock ran out has put the case back in front of an admin. escalatedAt
// therefore means "handed over for the round the case is on now", and the writes
// that start a new round clear it (a new request to the seller, a reopen, an
// answer). The claim also pins the clock it read, so a run can only ever hand over
// the round it actually saw: a case decided, re-chased or answered between the page
// read and its turn is left alone instead of being described to an admin in
// sentences that are already false.
import { adminRecipient } from "@packages/libs/notify/admins";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { unset } from "@packages/libs/mongo/unset";

const logger = createLogger("order-service");

/** Ten minutes: long enough to cover a slow write, short enough to retry soon. */
export const ESCALATION_LEASE_MS = 10 * 60 * 1000;

export const escalationLeaseUntil = (now: Date) => new Date(now.getTime() + ESCALATION_LEASE_MS);

export type EscalationKind = "seller_clock_expired" | "seller_answered";

/**
 * The clock a hand-off is about.
 *
 * The expired-clock pass is about the deadline the seller was given, and the
 * answered pass is about the answer that moved the case to open. Each is written
 * by the event that starts its round, so neither needs a writer to remember to
 * change a counter - and the claim can pin the exact value it read.
 */
export const escalationClockField = (kind: EscalationKind) =>
  kind === "seller_answered" ? "sellerAnsweredAt" : "adminRequestDueAt";

/** The clock's value on a case, as a Date, or null when the case carries none. */
export const escalationClockAt = (orderCase: any, kind: EscalationKind): Date | null => {
  const value = orderCase?.[escalationClockField(kind)];
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
};

/**
 * The cases a run may hand over: this exact round of the clock, still open, not
 * already handed over for it, and not inside somebody else's lease.
 *
 * Every optional column goes through unset(): a plain null matches nothing on
 * Mongo when the column was never written.
 */
export const escalationClaimWhere = (
  orderCase: { id: string; status?: string | null; adminRequestDueAt?: any; sellerAnsweredAt?: any },
  now: Date,
  kind: EscalationKind = "seller_clock_expired",
) => {
  const clockAt = escalationClockAt(orderCase, kind);
  return {
    id: orderCase.id,
    // The case as the run read it. A case decided, or one whose status moved on,
    // between the page read and its turn is not handed over: the admin would be
    // told that nothing has been decided about a case that was decided seconds
    // earlier.
    ...(orderCase.status ? { status: orderCase.status } : {}),
    // And the clock it read: an admin who chased the seller again, or a seller who
    // answered, has started a new round, and this run's sentences describe the old
    // one.
    ...(clockAt ? { [escalationClockField(kind)]: clockAt } : {}),
    AND: [
      unset("decidedAt"),
      // Written for one round and cleared by the writes that start the next, so it
      // excludes this case only while this round is the one already handed over.
      unset("escalatedAt"),
      {
        OR: [
          ...unset("escalationLeaseUntil").OR,
          { escalationLeaseUntil: { lte: now } },
        ],
      },
    ],
  };
};

/**
 * What the log may say after a refusal.
 *
 * The old line said "it is still awaiting a person; the next run tries again" for
 * every reason, which is false for a case that was decided, re-chased or answered
 * while this run was reading it: those are not retried, because the round they
 * belonged to is over. A log that promises a retry that will never come sends
 * someone looking for a stuck case that is not stuck.
 */
export const refusalFollowUp = (reason?: string): string =>
  reason === "already_decided" || reason === "status_changed" || reason === "clock_changed" || reason === "case_missing"
    ? "It is no longer the case this run read, so there is nothing to retry."
    : reason === "already_escalated"
      ? "This round already reached an admin, so there is nothing to retry."
      : "It is still waiting for a person; the next run tries again.";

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

/**
 * Why a claim did not land, read from the case rather than assumed.
 *
 * The caller logs this, so it must not say "another run holds it" about a case
 * that was decided, and must not say "it is still waiting" about one that has
 * moved on. One read, only on the losing path, so a normal run pays nothing.
 */
const refusalFor = async (input: {
  db: any;
  orderCase: any;
  kind: EscalationKind;
}): Promise<EscalationResult> => {
  const { db, orderCase, kind } = input;
  let current: any;
  try {
    current = await db.order_cases.findUnique({ where: { id: orderCase.id } });
  } catch {
    return {
      ok: false,
      reason: "claim_lost",
      message: "another run holds this case, or it moved on while this run was reading it",
    };
  }
  if (!current) {
    return { ok: false, reason: "case_missing", message: "this case no longer exists" };
  }
  if (current.decidedAt) {
    return {
      ok: false,
      reason: "already_decided",
      message: "this case was decided while the run was reading it",
    };
  }
  if (orderCase.status && current.status !== orderCase.status) {
    return {
      ok: false,
      reason: "status_changed",
      message: `this case moved from ${orderCase.status} to ${current.status} while the run was reading it`,
    };
  }
  const readAt = escalationClockAt(orderCase, kind);
  const currentAt = escalationClockAt(current, kind);
  if (readAt && currentAt && currentAt.getTime() !== readAt.getTime()) {
    return {
      ok: false,
      reason: "clock_changed",
      message: `the clock this run read (${readAt.toISOString()}) is no longer the case's (${currentAt.toISOString()})`,
    };
  }
  if (current.escalatedAt) {
    return {
      ok: false,
      reason: "already_escalated",
      message: "this case has already been handed to an admin for this round",
    };
  }
  return { ok: false, reason: "lease_held", message: "another run holds this case" };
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

  // A case with no clock has no round to hand over, and a hand-off written for it
  // would be a notice about nothing. Both callers read their cases through a query
  // that requires the clock, so this is a guard against a future caller, not a
  // state the product reaches today.
  if (!escalationClockAt(orderCase, kind)) {
    return {
      ok: false,
      reason: "no_clock",
      message: `this case carries no ${escalationClockField(kind)}, so there is no round to hand over`,
    };
  }

  // The lease is the claim: two runs cannot both hold it, and the one that loses
  // writes nothing and tells nobody.
  const claimed = await db.order_cases.updateMany({
    where: escalationClaimWhere(orderCase, now, kind),
    data: { escalationLeaseUntil: lease },
  });
  if (claimed?.count !== 1) {
    return refusalFor({ db, orderCase, kind });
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
        // The order page, where the case is read and decided. This used to point at the
        // orders list, on the grounds that "there is no admin screen for a single case
        // yet" - and a list of orders cannot decide anything, so the notice told a
        // person to go and decide a case and sent them somewhere that could not. The
        // order page now draws the case whether or not the order's refund state says
        // "manual_pending", so this is the surface the sentence is asking for. The ids
        // stay in the message: the link carries the order, the sentence carries which
        // case on it.
        redirect_link: `/order/${orderCase.orderId}`,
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
    //
    // The lease alone is not enough to say this run still owns the round it
    // described. An admin re-chasing the seller, or the seller answering, in the
    // window between the claim and this line leaves the lease where it was - those
    // writes are about the round, not about the claim - and a stamp keyed only on
    // the lease would land on the row that now carries a new clock: the new round
    // would be marked as handed over with no notice written for it, and the sweep's
    // page, which filters on an unset stamp, would not look at it again until some
    // other round-start cleared it. Pinning the clock leaves the row unstamped for
    // the new round instead, which is a case the next run picks up.
    const clockAt = escalationClockAt(orderCase, kind);
    const stamped = await db.order_cases.updateMany({
      where: {
        id: orderCase.id,
        escalationLeaseUntil: lease,
        ...(clockAt ? { [escalationClockField(kind)]: clockAt } : {}),
      },
      data: { escalatedAt: now, escalatedReason: kind, escalationLeaseUntil: null },
    });
    if (stamped?.count !== 1) {
      logger.warning(
        `[case-sweep] run ${runId} told an admin about ${orderCase.id} and did not stamp it: the lease or the round it described had moved on, so the row is left unstamped for the round it now holds and the next run reads it again.`,
      );
    }
  } catch (error: any) {
    // The lease is left where it is: it runs out on its own and the next run
    // tries again. Nothing is marked as escalated, so nothing is skipped.
    return { ok: false, reason: "escalation_failed", message: String(error?.message || error) };
  }

  return { ok: true };
};
