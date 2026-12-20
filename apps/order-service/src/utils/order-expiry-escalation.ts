import type { Prisma } from "@prisma/client";
// The work item an order gets when the abandonment sweep cannot settle it.
//
// Row 1193. Two branches of the sweep deliberately leave an order alone: the provider says
// its payment is live (`succeeded`, `processing`, `requires_capture`), or the provider read
// threw. Neither may close the order - the first may already be paid, and the second may be
// paid and unreadable - but until now "leave it" meant "leave it forever": the order stayed
// pending_payment, the only trace was a warning line, and the sweep-attempt stamp existed to
// move it to the back of the page rather than to raise it.
//
// Not to be confused with reconciliation-queue.ts next door. That one is a redis list of
// *payments* that landed with nothing attached, re-read at Stripe and dropped when the money
// is back. This one is a database row per *order* the sweep could not settle, and it leaves
// only when a person records a decision. Two different questions, two different lifetimes,
// and the names say which is which.
import { unset } from "@packages/libs/mongo/unset";
import {
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
} from "@packages/utils/reconciliation-reason";
import type { WorkItemDecision } from "@packages/utils/reconciliation-work-decisions";

// Which queue the row belongs to. The table is shared - the refund queue's version is a
// later row that uses it rather than growing a second copy of the same columns - so every
// reader filters on this.
export const ORDER_EXPIRY_QUEUE = "order_expiry";

// Two codes, not one. A payment the provider says is live is a money question - a webhook
// that has not arrived - and a provider read that failed is a vendor question. A queue with
// one code for both sends the second to whoever owns the first.
export const PAYMENT_UNCONFIRMED_AT_EXPIRY = "payment_unconfirmed_at_expiry";
export const PROVIDER_UNREACHABLE_AT_EXPIRY = "provider_unreachable_at_expiry";

export const ORDER_EXPIRY_REASON_CODES = [
  PAYMENT_UNCONFIRMED_AT_EXPIRY,
  PROVIDER_UNREACHABLE_AT_EXPIRY,
] as const;

export type OrderExpiryReasonCode = (typeof ORDER_EXPIRY_REASON_CODES)[number];

const SENTENCE: Record<OrderExpiryReasonCode, string> = {
  [PAYMENT_UNCONFIRMED_AT_EXPIRY]: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  [PROVIDER_UNREACHABLE_AT_EXPIRY]: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
};

// The sentence the order carries. One map, so the queue's code and the order's stamp cannot
// drift into saying different things about the same row.
export const orderExpiryReasonSentence = (code: OrderExpiryReasonCode): string => SENTENCE[code];

export type EscalateUnsettledOrderInput = {
  orderId: string;
  reasonCode: OrderExpiryReasonCode;
  now?: Date;
};

export type EscalationDeps = {
  prisma: any;
  logger: { warning: (message: string) => void };
};

/**
 * Hands an order the sweep could not settle to the queue, and stamps it out of the sweep's
 * set. Returns whether a work item was written.
 *
 * Both writes happen in one transaction, and neither is written alone: a stamp without a work
 * item hides the order from every later sweep and leaves nobody holding it, and a work item
 * without a stamp leaves the sweep free to abandon an order a person is already working.
 *
 * The stamp is claimed on `pending_payment` and unstamped, so an order that moved between the
 * sweep's read and this write is not this branch's to hold; the transaction then writes no
 * work item either.
 *
 * A row that is already queued is left alone - one question, one row - and a row a person has
 * already decided is not reopened by a later sweep: the decision is the record, and asking the
 * same person again reads as a bug in the queue.
 *
 * Fails soft. A queue write that throws leaves the order exactly where it was - still
 * pending_payment, still selected by the next run - which is the state it was in before this
 * module existed, so the sweep is never worse off for the attempt.
 */
export const escalateUnsettledOrder = async (
  deps: EscalationDeps,
  input: EscalateUnsettledOrderInput,
): Promise<boolean> => {
  const now = input.now ?? new Date();
  try {
    return await deps.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const existing = await tx.reconciliation_work_items.findUnique({
        where: { queue_subjectId: { queue: ORDER_EXPIRY_QUEUE, subjectId: input.orderId } },
        select: { id: true, decidedAt: true },
      });
      if (existing) return false;

      const stamped = await tx.orders.updateMany({
        where: { id: input.orderId, status: "pending_payment", AND: [unset("needsReconciliationAt")] },
        data: {
          needsReconciliationAt: now,
          // Row 1189 made the kind the thing readers decide on, with the sentence kept as
          // history and as the fallback for rows stamped before kinds existed. This writer
          // records both, in the same update, so no reader has to compare prose for a row
          // the sweep stamped. The code and the kind are the same string by construction.
          reconciliationKind: input.reasonCode,
          reconciliationReason: orderExpiryReasonSentence(input.reasonCode),
        },
      });
      if (stamped.count === 0) return false;

      await tx.reconciliation_work_items.create({
        data: {
          queue: ORDER_EXPIRY_QUEUE,
          subjectId: input.orderId,
          reasonCode: input.reasonCode,
          dueAt: now,
        },
      });
      return true;
    });
  } catch (error) {
    deps.logger.warning(
      `[order-lifecycle] Could not hand order ${input.orderId} to the reconciliation queue (${input.reasonCode}); it stays in the sweep and the next run tries again: ${error}`,
    );
    return false;
  }
};

// Row 1224. The work item is a snapshot taken at escalation, and nothing watches the order
// afterwards: the three writers on this table create a row, take one and decide one, and not one
// of them reads the order again. So a payment that lands after the checkout window leaves the row
// still saying the payment was open at expiry, for an order that has since been paid, and two
// queues hold the same order with reasons that contradict each other.
//
// It is closed at the order's own write, because that is the moment the fact changes and the write
// that cannot race a sweep. The mechanism is the escalation's transaction, not its where clause: it
// reads the order with findUnique, which locks nothing, then writes it with updateMany, and that
// compare-and-set write holds a document lock on the order from the write until the transaction
// commits or aborts. Three cases, and only the middle one aborts:
//
//   - The payment's stamp commits before the escalation reads. findUnique sees the new value, the
//     unset(needsReconciliationAt) predicate matches nothing, the compare-and-set returns 0, and
//     escalateUnsettledOrder returns false. No write conflict, no abort, and no row is created.
//   - The stamp commits between the escalation's read and its commit. The transaction's snapshot is
//     stale, the guarded write matches, and Mongo aborts at commit. This is the only case that is a
//     write conflict, and the one Prisma throws as P2034. order-refund-record.ts:288-297 records the
//     same pattern at this Prisma version, where the snapshot inside the transaction still shows the
//     old value; that is evidence from the build of that path, written for a different writer, not a
//     proof of driver timing.
//   - The stamp arrives while the lock is held. It waits for the lock, then applies against the
//     committed document and re-evaluates its own predicate.
//
// The outcome is the same in all three: no work item is left open behind the close. In the first and
// second the row is never created. In the third the escalation commits and the payment's own write
// closes the row it created, which is the write below. The where clause matching nothing is the
// effect and not the guard: inside a transaction it can match a stale snapshot and lose at commit.
//
// The money path cannot lose that race in the same way. The payment's stamp is a single-document
// updateMany outside any transaction, so it has no commit to be aborted at: it waits for the lock
// and then applies against the committed document. And if it throws for any other reason,
// createOrder's catch deletes the event claim and hands it back, so Stripe's retry is a fresh
// attempt rather than a duplicate answered as one.
//
// A read-time join would hide the row while leaving it counted as work, and the count of rows that
// need a person is the figure a person triages on.
//
// Closed through the decision columns rather than deleted, because the row is the record that the
// question was owed and how it ended. decidedBy is left unset because no person decided this, and a
// machine-written name in that column would read as one; decidedByType names the writer instead, so
// "a machine closed this" is a value someone can query rather than an absence. The decision is
// payment_taken because that is what happened to the money, which is the axis the closed set is
// defined on, and the note says who closed the row and why so it cannot be read as an operator's
// finding.
const SUPERSEDING_DECISION: WorkItemDecision = "payment_taken";

export const SUPERSEDED_BY_LATE_PAYMENT_NOTE =
  "Closed automatically when the payment landed: the provider reported this order's payment as succeeded after the checkout window, so the question this row was raised about has been answered. No person recorded this and no order state was changed here; the order's own reconciliation row carries the payment.";

// The convention for decidedByType, stated once. The value is either a person's type ("admin") or
// "system:<cause>", and anything beginning "system:" is a writer and not a person. This is the same
// distinction audit-log.ts draws with actorType, where "system" is the service acting on its own
// behalf. The column exists because an unset decidedBy cannot be told apart from a row written
// before that column existed or by a writer that forgot to set it: absence says nothing, and a value
// can be found by a query.
// The prefix is exported on its own so a reader that counts machine closes filters on the same
// string the writers build their value from. A second system writer that invented its own prefix
// would be counted as a person's finding, which is how the figure goes quiet.
export const SYSTEM_DECIDED_BY_PREFIX = "system:";

export const SYSTEM_DECIDED_BY_LATE_PAYMENT = `${SYSTEM_DECIDED_BY_PREFIX}late-payment`;

// Two automatic causes close a row, and neither is a person: the payment landing after the window
// (row 1224) and the money coming back in full on the clear (row 1193). Each names itself through
// the same prefix, so "which machine closed this, and why" stays one query rather than a list of
// prefixes a reader has to know.
export type SupersededExpiryOutcome = {
  decision: WorkItemDecision;
  note: string;
  decidedByType: string;
};

export const SYSTEM_DECIDED_BY_REFUNDED_IN_FULL = `${SYSTEM_DECIDED_BY_PREFIX}refunded-in-full`;

export const LATE_PAYMENT_SUPERSEDES: SupersededExpiryOutcome = {
  decision: SUPERSEDING_DECISION,
  note: SUPERSEDED_BY_LATE_PAYMENT_NOTE,
  decidedByType: SYSTEM_DECIDED_BY_LATE_PAYMENT,
};

// The words are the arm's, not this function's: the caller passes the note the refund outcome
// already carries, so the sentence names the source that decided the row - the provider's answer or
// the order's own record - and the figure that goes with that source. A sentence composed here
// would have to be true for every arm at once, and no single sentence is: the provider's answer
// carries no amount at all, and the record's figure is not the provider's to report.
//
// The note is the record of why the row was decided, written for whoever reads the row's history. No
// screen renders a decided row's note today: the queue lists undecided rows only, filtering on
// unset(decidedAt), and the queue's page has no note field. It still has to be true, because it is
// the record.
export const refundInFullSupersedes = (note: string): SupersededExpiryOutcome => ({
  decision: "payment_refunded",
  note,
  decidedByType: SYSTEM_DECIDED_BY_REFUNDED_IN_FULL,
});

// Where this sits, stated once for both callers, because they differ and a reader must not believe
// either comment for the other. The clear's full-refund close runs inside the transaction that
// closes the order: the row and the order commit together, so neither can be left behind by the
// other. The late-payment close runs after the stamp's own write has committed, because that write
// is a single document with no transaction to join: a failure there is logged and leaves the row
// undecided, which is the state the queue exists to show.
//
// The invariant this function carries: it is the only writer of a decided row that is not a person.
// A decided row is reachable two ways - the decide route, which requires an admin, and this close,
// which names its cause through decidedByType. A machine close arriving any other way is a defect,
// not a variation, and the queue's decision figure depends on it: everything this function writes
// is counted in systemCloses and nothing else is.
export const closeSupersededExpiryWorkItem = async (
  client: {
    reconciliation_work_items: { updateMany: (args: any) => Promise<{ count: number }> };
  },
  orderId: string,
  now: Date,
  // The cause is named by the caller rather than fixed here: a close that defaulted to
  // payment_taken would record the wrong fact for the refund path, and the two causes differ in
  // exactly the thing the row exists to record.
  outcome: SupersededExpiryOutcome = LATE_PAYMENT_SUPERSEDES,
): Promise<boolean> => {
  // The row is identified by the pair the table is unique on, so this needs no read of the order
  // first - and in particular no read of the expiry kind the payment write is about to replace.
  const closed = await client.reconciliation_work_items.updateMany({
    where: { queue: ORDER_EXPIRY_QUEUE, subjectId: orderId, AND: [unset("decidedAt")] },
    data: {
      decidedAt: now,
      decision: outcome.decision,
      decisionNote: outcome.note,
      decidedByType: outcome.decidedByType,
    },
  });
  return closed.count > 0;
};
