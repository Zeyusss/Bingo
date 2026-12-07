// A paid session whose completion was refused while a case held the money leaves
// an obligation behind (written in controllers/order/shared.ts). It is drained
// here, by the case's own decision, because that is already the one place allowed
// to spend a held order's money.
//
// Two rules this file exists to keep, both measured against the query that
// refunds rather than reasoned about:
//
// - An order another case holds is never closed or queued here. The close carries
//   noCaseHoldsTheMoney(), the clause every unattended close carries, because
//   settle-pending-refund selects Cancelled + refundStatus "pending" with no case
//   filter of its own: closing a held order here hands it straight to that refund
//   while its case is still open.
// - The obligation survives the cases. The row is per session and the hold is per
//   order, so a drain that leaves another case's order still held keeps the row
//   "held" instead of settling it. Settling it there is the same defect from the
//   other side: the second case's decision reads a settled row, answers
//   nothing_owed, and its order is never closed or refunded at all.
//
// A drain runs in two places, and both go through drainRefundObligationBySession:
// the case's decision, which knows the order it decided, and the webhook's
// redelivery path, which knows only the session. The second exists because a held
// row can be written after its only drain has already run - the decision commits
// and clears the mark, then the delivery that was in flight writes the obligation
// - and nothing else would ever drain it. Stripe stops redelivering once the row
// is acked, so the row has to be settled where it is found.
//
// The drain's answer is a named state, never a boolean. Only "drained" means it
// closed the session's orders and queued their refund. "nothing_owed" is a
// decision with nothing to drain, and "held" is money that stays where it is
// because another case still holds an order of the session.
import { noCaseHoldsTheMoney } from "./case-rules";

export type DrainOutcome = "drained" | "nothing_owed" | "held";

export interface DrainResult {
  outcome: DrainOutcome;
  sessionId?: string;
}

const OWED_NOTE =
  "Payment captured but the order could not complete while a case held the money; the case decided, so the refund is queued.";

export const drainRefundObligationBySession = async (
  db: any,
  input: {
    sessionId: string;
    now?: Date;
    /** The case whose decision is draining, when a decision is doing it. */
    caseId?: string;
    /**
     * The order the decision resolved. It is excluded from the close and from the
     * still-held read because the decision already dealt with it; the redelivery
     * path has no such order and passes nothing.
     */
    excludeOrderId?: string;
  },
): Promise<DrainResult> => {
  const obligation = await db.refund_obligations.findUnique({
    where: { sessionId: input.sessionId },
  });
  if (!obligation || obligation.status !== "held") return { outcome: "nothing_owed" };

  const now = input.now ?? new Date();

  // No decision keeps money beyond the order it was decided on. A fraud finding,
  // a recorded goods receipt or a replacement resolves that one order; the
  // session's other orders are not its to keep, and leaving them pending with no
  // row recording them as owed is money stranded rather than money protected. So
  // there is no branch here that stops the drain: the deciding order is excluded
  // below because the decision resolved it, and everything else is dealt with.

  // The claim is taken before any order is touched, so a claim lost to another
  // decision on this session means this one writes nothing at all, rather than
  // closing orders and then failing to record that it did.
  const claimed = await db.refund_obligations.updateMany({
    where: { id: obligation.id, status: "held" },
    data: {
      status: "drained",
      drainedAt: now,
      ...(input.caseId ? { drainedByCaseId: input.caseId } : {}),
    },
  });
  if (claimed?.count !== 1) {
    // A zero here is three different things and only two of them are success:
    // the row was already drained, another drain took it at the same moment, or
    // the row this drain read is not there any more. The first two leave nothing
    // for this caller to do. The third means the session has lost its record, and
    // answering nothing_owed would report that as done. One read says which: the
    // row's status tells the two successes apart from nothing at all, so the
    // common path pays nothing and the rare one is not swallowed.
    const after = await db.refund_obligations.findUnique({
      where: { id: obligation.id },
      select: { status: true },
    });
    if (!after) {
      throw new Error(
        `The refund obligation for session ${input.sessionId} was read as held and then could not be claimed: the row is gone. Nothing was closed.`,
      );
    }
    return { outcome: "nothing_owed" };
  }

  // What this drain may close: the session's orders no case holds, minus the one
  // this decision decided, minus any order a case has ever been opened on. A
  // decided case's order is that decision's to settle - a no_refund there keeps
  // its money - and closing it here would return money a person kept.
  const candidates = await db.orders.findMany({
    where: {
      sessionId: input.sessionId,
      status: { in: ["pending_payment", "abandoned"] },
      ...(input.excludeOrderId ? { id: { not: input.excludeOrderId } } : {}),
      ...noCaseHoldsTheMoney(),
    },
    select: { id: true },
  });
  const candidateIds: string[] = (candidates ?? []).map((row: any) => row.id);
  const everCased: string[] = candidateIds.length
    ? (
        await db.order_cases.findMany({
          where: { orderId: { in: candidateIds } },
          select: { orderId: true },
        })
      ).map((row: any) => row.orderId)
    : [];
  const toClose = candidateIds.filter((id) => !everCased.includes(id));

  const closed = toClose.length
    ? await db.orders.updateMany({
        where: {
          id: { in: toClose },
          sessionId: input.sessionId,
          status: { in: ["pending_payment", "abandoned"] },
          // Kept on the write as well as on the read above: the clause every
          // unattended close carries, because settle-pending-refund selects
          // Cancelled + refundStatus "pending" with no case filter of its own.
          ...noCaseHoldsTheMoney(),
        },
        data: {
          status: "Cancelled",
          refundStatus: "pending",
          refundNote: OWED_NOTE,
          updatedAt: now,
        },
      })
    : { count: 0 };

  // What is left in the session that a case still holds. Anything left means the
  // obligation is not finished and stays held for that case's decision.
  const left = await db.orders.findMany({
    where: {
      sessionId: input.sessionId,
      status: { in: ["pending_payment", "abandoned"] },
      ...(input.excludeOrderId ? { id: { not: input.excludeOrderId } } : {}),
    },
    select: { openCaseId: true, fundsFrozenAt: true },
  });
  const stillHeld = (left ?? []).some((row: any) => row.openCaseId || row.fundsFrozenAt);

  const outcome: DrainOutcome = stillHeld
    ? "held"
    : closed?.count > 0
      ? "drained"
      : "nothing_owed";
  const stamped = await db.refund_obligations.updateMany({
    where: { id: obligation.id },
    // A row that is waiting again must not read as though it was drained by
    // someone: the stamps come off with the status.
    data: stillHeld
      ? { status: "held", drainOutcome: outcome, drainedAt: null, drainedByCaseId: null }
      : { status: "drained", drainOutcome: outcome },
  });
  // This row was claimed by this run a few statements above, so it cannot have
  // gone: a zero here means the obligation vanished under a claim this run holds,
  // and returning quietly would leave its status unwritten. Throwing inside the
  // caller's transaction aborts it, which is the safe direction.
  if (stamped?.count !== 1) {
    throw new Error(
      `The refund obligation for session ${input.sessionId} was claimed and then could not be stamped: the row is gone. The drain wrote nothing.`,
    );
  }
  return { outcome, sessionId: input.sessionId };
};

export const drainRefundObligation = async (
  tx: any,
  input: {
    orderId: string;
    caseId: string;
    now?: Date;
  },
): Promise<DrainResult> => {
  const order = await tx.orders.findUnique({
    where: { id: input.orderId },
    select: { sessionId: true },
  });
  if (!order?.sessionId) return { outcome: "nothing_owed" };
  return drainRefundObligationBySession(tx, {
    sessionId: order.sessionId,
    now: input.now,
    caseId: input.caseId,
    excludeOrderId: input.orderId,
  });
};
