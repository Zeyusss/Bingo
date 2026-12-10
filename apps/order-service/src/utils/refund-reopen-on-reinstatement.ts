// A refund decision the loss made impossible, made possible again.
//
// A case decides the buyer gets their money back and the drain carries it out. If the bank
// has taken the payment on a chargeback, the drain cannot: its candidate filter excludes a
// "disputed" order (refundCloseable, refund-obligations.ts:79-82), so it closes nothing and
// stamps the obligation drained with outcome nothing_owed. The decision is spent, the row is
// retired, and `charge.dispute.funds_reinstated` then takes the loss off the order - which
// leaves a buyer whose refund was awarded with no refund, and nothing left that would ask.
//
// This is the one place that puts such a decision back, and it is deliberately narrow: the
// handler calls it only for the orders its own win arm has just cleared, and only for an
// obligation that says it was drained having found nothing to do. Anything else - a row that
// was never drained, a row drained because the money moved, an outcome this file does not
// know - fails closed and is skipped rather than treated as the same thing.
//
// The handler does not move money here. It removes the obstacle and calls the drain, which is
// the one function allowed to spend a held order's money, so the refund is queued by the same
// code a case decision uses.
import { drainRefundObligationBySession } from "./refund-obligations";

/**
 * The only drain outcome this may re-open. An allow-list, not a "not this one": a future
 * outcome is a new fact about a session's money, and reading it as "the loss blocked it"
 * would re-open a decision that was drained for a reason nobody has classified.
 */
export const REOPENABLE_DRAIN_OUTCOMES = ["nothing_owed"] as const;

/** What the row records about why it is held again. */
export const REOPEN_REASON = "dispute-loss-reversed";

export type ReopenResult = {
  reopened: Array<{
    sessionId: string;
    obligationId: string;
    orderIds: string[];
    amountMinor: number;
    outcome: string;
  }>;
  skipped: Array<{ sessionId: string; reason: string }>;
};

export const reopenRefundsDrainedByLoss = async (input: {
  db: any;
  /** The payment whose loss was reversed. Only for the log and the record. */
  paymentIntentId: string;
  disputeId: string;
  /** The Stripe event that did it, kept on the row so the re-opening is attributable. */
  eventId: string;
  /** The orders this reinstatement took the loss off: the rows the win arm cleared. */
  orders: Array<{ id: string; sessionId?: string | null }>;
  now?: Date;
  /** Injectable so a spec can answer per session without a database. */
  drain?: typeof drainRefundObligationBySession;
  log?: any;
}): Promise<ReopenResult> => {
  // Named `client` here because the transaction's own handle is called `db` inside the
  // callback: this file's writes are the ones count-guard reads, and it reads `db.`.
  const client = input.db;
  const now = input.now ?? new Date();
  const drain = input.drain ?? drainRefundObligationBySession;
  const log = input.log;
  const result: ReopenResult = { reopened: [], skipped: [] };

  const bySession = new Map<string, string[]>();
  for (const order of input.orders ?? []) {
    if (!order?.id) continue;
    if (!order.sessionId) {
      result.skipped.push({ sessionId: "", reason: `order ${order.id} has no session` });
      continue;
    }
    bySession.set(order.sessionId, [...(bySession.get(order.sessionId) ?? []), order.id]);
  }

  const failures: string[] = [];

  for (const [sessionId, orderIds] of bySession) {
    try {
      const obligation = await client.refund_obligations.findUnique({ where: { sessionId } });
      if (!obligation) {
        result.skipped.push({ sessionId, reason: "no obligation on the session" });
        continue;
      }
      // A row that is not drained was never carried out, so there is nothing to put back:
      // a held row is already in front of its case, and re-draining it here would spend a
      // decision that is still pending.
      if (obligation.status !== "drained") {
        result.skipped.push({ sessionId, reason: `obligation is ${obligation.status}, not drained` });
        continue;
      }
      if (!REOPENABLE_DRAIN_OUTCOMES.includes(obligation.drainOutcome)) {
        // Fail closed. "drained" means money moved, "held" means another case owns it, and an
        // outcome this file has never seen is a fact nobody has classified.
        result.skipped.push({
          sessionId,
          reason: `drain outcome ${obligation.drainOutcome ?? "absent"} is not one the loss blocked`,
        });
        continue;
      }

      const drained = await client.$transaction(async (db: any) => {
        // The claim is the row's own state, not the one read a statement ago: a second
        // reinstatement, or a person, cannot take this row from under this one. A zero means
        // someone else moved it, which leaves nothing for this call to do.
        const reopened = await db.refund_obligations.updateMany({
          where: { id: obligation.id, status: "drained", drainOutcome: obligation.drainOutcome },
          data: {
            status: "held",
            drainOutcome: null,
            drainedAt: null,
            drainedByCaseId: null,
            reopenedByEventId: input.eventId,
            reopenedAt: now,
            reopenReason: REOPEN_REASON,
          },
        });
        if (reopened?.count !== 1) return null;
        // The same drain a case decision calls. It decides what the session's orders get; this
        // file never writes an order or a refund itself.
        return drain(db, { sessionId, now });
      });

      if (!drained) {
        result.skipped.push({ sessionId, reason: "the obligation was taken by someone else" });
        continue;
      }

      // One line, because this is the only place an event puts money back on the table and it
      // has to be visible without anyone going looking.
      log?.warning?.(
        `[stripe] refund re-opened on a reversed loss: orders ${orderIds.join(", ")}, ` +
          `${(Number(obligation.amountMinor ?? 0) / 100).toFixed(2)} EGP, event ${input.eventId}, ` +
          `session ${sessionId}, dispute ${input.disputeId}, obligation ${obligation.id}, ` +
          `drain answered ${drained.outcome}`,
      );

      result.reopened.push({
        sessionId,
        obligationId: obligation.id,
        orderIds,
        amountMinor: Number(obligation.amountMinor ?? 0),
        outcome: String(drained.outcome),
      });
    } catch (error: any) {
      // One session's failure must not decide the others, and it must not be swallowed
      // either: the caller redelivers, and the re-open is idempotent on the row's own state.
      failures.push(`${sessionId}: ${error?.message ?? error}`);
      log?.error?.(`[stripe] could not re-open the refund for session ${sessionId}: ${error?.message ?? error}`);
    }
  }

  if (failures.length) {
    throw new Error(`refund re-open failed for ${failures.join("; ")}`);
  }

  return result;
};
