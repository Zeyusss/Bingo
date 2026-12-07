// A paid session whose completion was refused while a case held the money leaves
// an obligation behind (written in controllers/order/shared.ts). It is drained
// here, by the case's own decision, because that is already the one place allowed
// to spend a held order's money.
//
// The drain's answer is a named state, never a boolean. Only "drained" means it
// closed the session's orders and queued their refund. "nothing_owed" is a
// decision with nothing to drain, and it is recorded as that: a drain that did
// nothing and reports success is the defect the reconciliation rows keep finding.
import { keepsTheMoney } from "./case-rules";

export type DrainOutcome = "drained" | "nothing_owed" | "kept";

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
    outcome: string;
    reasonCode?: string | null;
    // True when the decision itself refunded this order. It is left alone then:
    // closing it here would queue a second refund of the same money.
    decisionRefundedThisOrder: boolean;
    now?: Date;
  },
): Promise<DrainResult> => {
  // A decision that finds fraud, or records that the buyer already has the
  // goods, is the only thing that keeps this money on purpose.
  if (keepsTheMoney(input.outcome, input.reasonCode)) return { outcome: "kept" };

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
  const closed = await tx.orders.updateMany({
    where: {
      sessionId: order.sessionId,
      status: { in: ["pending_payment", "abandoned"] },
      ...(input.decisionRefundedThisOrder ? { id: { not: input.orderId } } : {}),
    },
    data: {
      status: "Cancelled",
      refundStatus: "pending",
      refundNote: OWED_NOTE,
      updatedAt: now,
    },
  });
  const outcome: DrainOutcome = closed?.count > 0 ? "drained" : "nothing_owed";
  // Claimed on the status with the count read, so two decisions on one session
  // cannot both drain it.
  const claimed = await tx.refund_obligations.updateMany({
    where: { id: obligation.id, status: "held" },
    data: {
      status: "drained",
      drainedAt: now,
      drainedByCaseId: input.caseId,
      drainOutcome: outcome,
    },
  });
  if (claimed?.count !== 1) return { outcome: "nothing_owed" };
  return { outcome, sessionId: order.sessionId };
};
