import {
  drainRefundObligationBySession,
  refundCloseable,
} from "./refund-obligations";
import { caseStanding, noCaseHoldsTheMoney } from "./case-rules";

// Row 1636. A loss can leave a refund with no path back, and this is the path.
//
// The shape of the hole: a session's refund obligation is drained when the drain closes the
// session's orders into a queued refund. If a chargeback takes the money first, the order's
// refund state becomes "disputed" and the drain writes nothing to it. `charge.dispute.
// funds_reinstated` is then the only event that hands the money back - it clears the order's
// refund state to null (chargeback-order-writes.ts:258) and syncs the seller's wallet - and
// it stops there: nothing re-opens the obligation row and nothing re-runs the drain, so the
// buyer's refund that the loss interrupted is never sent.
//
// So this re-opens the row and lets the drain price it. It adds no refund path: the drain is
// the same function a case decision and the lifecycle job call, and it is the only thing here
// that closes an order or queues a refund.
//
// Why the drain on a re-opened row is not a second credit for the same money: the seller-side
// ledger writes are keyed once per dispute. A loss writes a `chargeback_loss` debit under
// `order:<id>:chargeback:<disputeId>`, the reinstatement writes a `chargeback_won` credit under
// the same key with `:won`, for the debit actually recorded rather than the face value of the
// refund. The drain itself writes no ledger row and no provider request; only when the buyer's
// refund settles does the settle path write its `sale_reversal` debit, which reduces the sale
// earning and does not repay the chargeback credit.
//
// Why it is idempotent by construction rather than guarded by a flag: the claim below only
// matches a row that is still `drained` AND whose `reopenedByDisputeIds` does not already carry
// this dispute. A redelivery of the same reinstatement finds its id there and writes nothing.
// Eligibility is not "drained and still unrefunded" - that would select an order whose refund
// is already queued and waiting on the provider, and it would select an order the drain left
// alone last time (a cased one, or one a guarded write refused) and re-open it on every
// delivery. It is bound to the sessions of the orders this decision actually cleared, and to the
// drain's own criteria on the orders of those sessions - which is the population the drain
// prices, and the only population those criteria describe (row 2046).

/**
 * "This session's obligation has not already been re-opened for this dispute."
 *
 * Two arms, and each one covers a row shape the other misses. Read them by what the client
 * does, not by what they look like they should do:
 *
 * - `isEmpty: true` matches a row whose list is PRESENT and empty. That is every row written
 *   since the field existed, because it is `String[] @default([])` (schema.prisma:1737). It
 *   does not match a row where the field is absent at all: Prisma's own confirmed bug on a
 *   scalar list over MongoDB (prisma/prisma#24604). An earlier version of this comment claimed
 *   the opposite - that absent and empty were one state - and it was wrong in the direction
 *   that reads as reassurance.
 * - `NOT: { has: disputeId }` matches any row whose list does not carry this dispute, and a
 *   Mongo negation matches documents that do not contain the field at all ($ne includes them).
 *   So this is the arm that reaches the ABSENT rows - written before the field existed, which
 *   are exactly the drained obligations a reinstatement is here to rescue - and it also matches
 *   a list that is present and empty.
 *
 * Which arm does the work, measured rather than reasoned: dropping the negation reddens the
 * legacy-row case; dropping `isEmpty` reddens only the shape witness in
 * refund-obligation-reopen.spec.ts, so no behaviour case depends on it and the negation is the
 * arm that does the work. `isEmpty` is the arm that states, in the query, which
 * shape the new rows have. Both are kept
 * - the explicit arm costs nothing and keeps the pair from depending on how a client compiles a
 * negation against an absent field - but nobody should read `isEmpty` as the arm that rescues
 * anything.
 *
 * `isEmpty`, not `isSet: false`: `isSet` is a filter for an optional SCALAR, and Prisma
 * validates the whole where before it touches a document, so `isSet` on an array throws
 * "Unknown argument isSet" on every call, not only on the rows it was meant to describe. That
 * threw on every reinstatement, and the handler's catch turned it into a reconciliation-queue
 * entry rather than an error anyone saw.
 */
export const notReopenedFor = (disputeId: string) => ({
  OR: [
    { reopenedByDisputeIds: { isEmpty: true } },
    { NOT: { reopenedByDisputeIds: { has: disputeId } } },
  ],
});

export type ReopenResult = {
  /** The sessions whose obligation this call re-opened, and what the drain said. */
  reopened: Array<{ sessionId: string; outcome: string }>;
  /** The orders this call left alone, and why, so a reader is not left to infer it. */
  skipped: Array<{ orderId: string; why: string }>;
};

export const reopenRefundObligationForClearedLoss = async (
  db: any,
  input: {
    /** The orders whose refund state this dispute's win cleared. Never a scan. */
    orderIds: string[];
    /** The dispute being reinstated. The idempotency key for the re-open. */
    disputeId: string;
    now?: Date;
  },
): Promise<ReopenResult> => {
  const now = input.now ?? new Date();
  const result: ReopenResult = { reopened: [], skipped: [] };
  const orderIds = [...new Set((input.orderIds ?? []).filter(Boolean))];
  if (orderIds.length === 0) return result;

  // Row 2046. The cleared orders are wanted for one thing here: the session each one belongs
  // to. Asking whether the CLEARED order is one the drain may close answers no for every id
  // this helper is ever handed. The ids come from `blockedOrderIds`, which only ever holds
  // orders whose refund state the win cleared from "disputed", and a win moves that column and
  // not the status - a paid order stays paid. So the filter below used to match nothing on
  // every call, and this helper, which has a live call site (orders.ts:2089-2091), could never
  // fire: measured on dadcb0ca, a reinstatement left the obligation `drained` and answered
  // `reopened: []`, `skipped: [A]`.
  //
  // So the first read asks only what the ids are, and the drain's criteria go where they
  // describe something: the session's orders, which is the population the drain prices
  // (refund-obligations.ts asks the same clause of the same population).
  const cleared = await db.orders.findMany({
    where: { id: { in: orderIds } },
    select: { id: true, sessionId: true },
  });
  const sessionOfOrder = new Map<string, string>();
  for (const row of cleared ?? []) {
    if (row?.id && row?.sessionId) sessionOfOrder.set(row.id, row.sessionId);
  }
  for (const orderId of orderIds) {
    if (!sessionOfOrder.has(orderId)) {
      result.skipped.push({
        orderId,
        why: "the order is not in a session, so there is no refund obligation row for it to re-open",
      });
    }
  }
  const sessionIds = [...new Set(sessionOfOrder.values())];
  if (sessionIds.length === 0) return result;

  // The drain's own criteria, asked of the orders it would actually price. Asked here as well
  // as inside the drain so a session with nothing the drain could close is not re-opened at
  // all: re-opening it would leave a row that says "held" over money no drain will ever move.
  const closeable = await db.orders.findMany({
    where: {
      sessionId: { in: sessionIds },
      status: { in: ["pending_payment", "abandoned"] },
      AND: [...noCaseHoldsTheMoney().AND, refundCloseable],
    },
    select: { id: true, sessionId: true },
  });
  const closeableBySession = new Map<string, string[]>();
  for (const row of closeable ?? []) {
    if (!row?.id || !row?.sessionId) continue;
    closeableBySession.set(row.sessionId, [
      ...(closeableBySession.get(row.sessionId) ?? []),
      row.id,
    ]);
  }

  // A case that still stands on an order keeps it, asked the way the drain asks it: a case in
  // flight, or one whose decision kept the money. This used to exclude every order a case had
  // ever been opened on, which is a rule the drain no longer holds - a case that decided to
  // refund does not stand on its order, the refund is what settles it - so a session skipped
  // here for that reason was skipped for a reason that had stopped being true.
  const closeableIds = [...new Set([...closeableBySession.values()].flat())];
  const standingIds = closeableIds.length
    ? (
        await db.order_cases.findMany({
          where: { orderId: { in: closeableIds } },
          select: { orderId: true, status: true, decisionOutcome: true },
        })
      )
        .filter((row: any) => caseStanding(row).owns)
        .map((row: any) => row.orderId)
    : [];

  // Which cleared orders belong to this session, so a session left alone says so about each of
  // them rather than about whichever id happened to be first.
  const clearedIn = (sessionId: string) =>
    [...sessionOfOrder.entries()]
      .filter(([, sid]) => sid === sessionId)
      .map(([orderId]) => orderId);

  for (const sessionId of sessionIds) {
    const openable = (closeableBySession.get(sessionId) ?? []).filter(
      (id) => !standingIds.includes(id),
    );
    if (openable.length === 0) {
      const why = (closeableBySession.get(sessionId) ?? []).length
        ? "a case still stands on every order of this order's session that the drain could close, so their money is that case's to settle"
        : "no order of this order's session is one the drain may close: none is pending_payment or abandoned with its refund undecided, or a case holds each one";
      for (const orderId of clearedIn(sessionId)) result.skipped.push({ orderId, why });
      continue;
    }
    // The claim. One conditional write decides which delivery re-opens this session, and the
    // dispute id inside it is what makes a redelivery a no-op rather than a second drain.
    const claimed = await db.refund_obligations.updateMany({
      where: {
        sessionId,
        status: "drained",
        ...notReopenedFor(input.disputeId),
      },
      // The stamps come off with the status: a row that is waiting again must not read as though
      // a case drained it at a time and by an id. The drain's own unrecognised arm clears the same
      // two for the same reason, but the invariant belongs at the write that makes a drained row
      // held again - this is that write.
      data: {
        status: "held",
        reopenedAt: now,
        drainedAt: null,
        drainedByCaseId: null,
        reopenedByDisputeIds: { push: input.disputeId },
      },
    });
    if (claimed?.count !== 1) {
      for (const orderId of clearedIn(sessionId)) {
        result.skipped.push({
          orderId,
          why: "the session's obligation is not a drained row this dispute has not already re-opened",
        });
      }
      continue;
    }
    const drained = await drainRefundObligationBySession(db, { sessionId, now });
    result.reopened.push({ sessionId, outcome: drained.outcome });
  }

  return result;
};
