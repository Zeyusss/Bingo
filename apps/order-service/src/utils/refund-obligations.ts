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

  const obligation = await tx.refund_obligations.findUnique({
    where: { sessionId: order.sessionId },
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
  const claimed = await tx.refund_obligations.updateMany({
    where: { id: obligation.id, status: "held" },
    data: { status: "drained", drainedAt: now, drainedByCaseId: input.caseId },
  });
  if (claimed?.count !== 1) return { outcome: "nothing_owed" };

  // What this drain may close: the session's orders no case holds, minus the one
  // this decision decided, minus any order a case has ever been opened on. A
  // decided case's order is that decision's to settle - a no_refund there keeps
  // its money - and closing it here would return money a person kept.
  const candidates = await tx.orders.findMany({
    where: {
      sessionId: order.sessionId,
      status: { in: ["pending_payment", "abandoned"] },
      id: { not: input.orderId },
      ...noCaseHoldsTheMoney(),
    },
    select: { id: true },
  });
  const candidateIds: string[] = (candidates ?? []).map((row: any) => row.id);
  const everCased: string[] = candidateIds.length
    ? (
        await tx.order_cases.findMany({
          where: { orderId: { in: candidateIds } },
          select: { orderId: true },
        })
      ).map((row: any) => row.orderId)
    : [];
  const toClose = candidateIds.filter((id) => !everCased.includes(id));

  const closed = toClose.length
    ? await tx.orders.updateMany({
        where: {
          id: { in: toClose },
          sessionId: order.sessionId,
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
  const left = await tx.orders.findMany({
    where: {
      sessionId: order.sessionId,
      status: { in: ["pending_payment", "abandoned"] },
      id: { not: input.orderId },
    },
    select: { openCaseId: true, fundsFrozenAt: true },
  });
  const stillHeld = (left ?? []).some((row: any) => row.openCaseId || row.fundsFrozenAt);

  const outcome: DrainOutcome = stillHeld
    ? "held"
    : closed?.count > 0
      ? "drained"
      : "nothing_owed";
  const stamped = await tx.refund_obligations.updateMany({
    where: { id: obligation.id },
    // A row that is waiting again must not read as though it was drained by
    // someone: the stamps come off with the status.
    data: stillHeld
      ? { status: "held", drainOutcome: outcome, drainedAt: null, drainedByCaseId: null }
      : { status: "drained", drainOutcome: outcome },
  });
  // The claim's count is read above and so is this one. The row was read and
  // claimed inside this transaction, and nothing in this file or in its one
  // caller deletes a refund_obligations row, so a stamp that matches nothing
  // means the row went between the claim and here. Unread, that closed the
  // session's orders and left the outcome unrecorded: a drain that reported
  // success over a row that no longer existed. Throwing rolls the transaction
  // back, so the caller retries or fails with the reason rather than recording a
  // drain that never landed.
  if (stamped?.count !== 1) {
    throw new Error(
      `The refund obligation for session ${order.sessionId} was claimed and then could not be stamped: the row is gone. The drain wrote nothing.`,
    );
  }
  return { outcome, sessionId: order.sessionId };
};
