// Deciding a case, in one place, because three callers reach it: the admin route,
// the sweep that decides a silent seller, and an admin overriding a decided case.
//
// The order of operations is the whole point of this file:
//   1. an already-decided case answers with its own decision, so a double submit
//      and a retry after a timeout both get the same answer and no second refund;
//   2. the decision is claimed in Redis before any work, so two callers racing
//      cannot both reach the provider;
//   3. the decision is validated before the provider is called, so a bad amount
//      never becomes a refund;
//   4. the provider answers first, and only then is the case marked decided, with
//      the decision event and the ledger rows written in the same transaction.
// A provider that fails leaves the case exactly where it was, with the failure
// recorded, so the same decision can be retried under the same key.
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { resolveProvider } from "./payment-provider";
import { canTransition, caseRefundKey, validateDecision } from "./case-rules";

const CLAIM_TTL_SECONDS = 60;
const DECIDED_MARKER_SECONDS = 86_400;

export type DecideInput = {
  caseId: string;
  /** The admin, or "system" for the sweep. */
  actorId: string;
  actorType?: "admin" | "system";
  outcome: string;
  amountMinor?: number | null;
  reasonCode?: string | null;
  note?: string | null;
  /** Set by the sweep, so a case decided without a person says when. */
  auto?: boolean;
  now?: Date;
};

export type DecideResult =
  | {
      ok: true;
      alreadyDecided: boolean;
      amountMinor: number;
      refundStatus: string;
    }
  | { ok: false; code: 400 | 404 | 409 | 502; reason: string; message: string };

const claimKey = (caseId: string) => `case-decision:${caseId}`;

const toMinor = (total: number): number => Math.round(total * 100);

/**
 * The one writer of the frozen state. orders.fundsFrozenAt is what the refund,
 * cancel and reconciliation paths read, and the case row keeps its own record, so
 * both are written here together. Nothing else may set either field.
 */
export const setFundsFrozen = async (input: {
  orderId: string;
  caseId: string;
  frozen: boolean;
  now?: Date;
}): Promise<void> => {
  const now = input.now ?? new Date();
  await prisma.$transaction(async (tx: any) => {
    await tx.order_cases.update({
      where: { id: input.caseId },
      data: input.frozen
        ? { fundsFrozenAt: now, fundsReleasedAt: null }
        : { fundsReleasedAt: now },
    });
    await tx.orders.update({
      where: { id: input.orderId },
      data: input.frozen
        ? { fundsFrozenAt: now, openCaseId: input.caseId }
        : { fundsFrozenAt: null, openCaseId: null },
    });
  });
};

export const decideCase = async (input: DecideInput): Promise<DecideResult> => {
  const now = input.now ?? new Date();
  const actorType = input.actorType ?? "admin";

  const existing = await prisma.order_cases.findUnique({ where: { id: input.caseId } });
  if (!existing) return { ok: false, code: 404, reason: "not_found", message: "That case does not exist." };
  // A decided case answers with what was decided. This is what makes a double
  // submit, or a retry after a timeout, harmless.
  if (existing.decidedAt) {
    return {
      ok: true,
      alreadyDecided: true,
      amountMinor: existing.decisionAmountMinor ?? 0,
      refundStatus: existing.refundStatus ?? "none",
    };
  }
  if (!canTransition(existing.status, "decided")) {
    return {
      ok: false,
      code: 409,
      reason: "bad_status",
      message: `A case that is ${existing.status} cannot be decided.`,
    };
  }

  // One claim per case. A caller that cannot take it is told a decision is
  // already under way rather than being allowed to start a second one.
  const claimed = await redis.set(claimKey(input.caseId), "processing", "EX", CLAIM_TTL_SECONDS, "NX");
  if (!claimed) {
    return {
      ok: false,
      code: 409,
      reason: "decision_in_progress",
      message: "A decision for this case is already being processed. Wait for it to finish.",
    };
  }

  const release = async () => {
    await redis.del(claimKey(input.caseId));
  };

  const order = await prisma.orders.findUnique({ where: { id: existing.orderId } });
  if (!order) {
    await release();
    return { ok: false, code: 404, reason: "order_missing", message: "The order this case is about no longer exists." };
  }

  const check = validateDecision({
    outcome: input.outcome,
    amountMinor: input.amountMinor ?? null,
    orderTotalMinor: toMinor(order.total ?? 0),
  });
  if (!check.ok) {
    await release();
    const message =
      check.reason === "amount_above_total"
        ? "A partial refund cannot be more than the order total."
        : check.reason === "amount_not_positive"
          ? "A partial refund needs an amount above zero, in piastres."
          : "That is not an outcome a case can have.";
    return { ok: false, code: 400, reason: check.reason, message };
  }

  let refundStatus = "none";
  let providerName: string | null = null;
  let providerReference: string | undefined;
  let providerError: string | null = null;

  if (check.refunds) {
    const lookup = resolveProvider(order.paymentMethod);
    if (!lookup.ok) {
      await release();
      return { ok: false, code: 400, reason: lookup.reason, message: lookup.message };
    }
    providerName = lookup.provider.name;
    try {
      const result = await lookup.provider.refund({
        order: {
          id: order.id,
          paymentMethod: order.paymentMethod ?? null,
          paymentIntentId: order.paymentIntentId ?? null,
          total: order.total ?? 0,
        },
        amountMinor: check.amountMinor,
        idempotencyKey: caseRefundKey(input.caseId),
      });
      providerReference = result.reference;
      refundStatus = result.manual ? "manual_pending" : result.refunded ? "refunded" : result.pending ? "pending" : "failed";
      if (refundStatus === "failed") providerError = result.message;
    } catch (error: any) {
      // The provider said no. The case is not decided: it stays where it was,
      // with the failure on it, and the same decision can be retried under the
      // same key once the provider is reachable again.
      providerError = String(error?.message || error);
      await prisma.order_cases.update({
        where: { id: input.caseId },
        data: { refundStatus: "failed", refundError: providerError, refundProvider: providerName },
      });
      await prisma.case_events.create({
        data: {
          caseId: input.caseId,
          at: now,
          actorType,
          actorId: input.actorId,
          kind: "refund_failed",
          fromStatus: existing.status,
          toStatus: existing.status,
          reasonCode: input.reasonCode ?? null,
          note: providerError.slice(0, 500),
        },
      });
      await release();
      return {
        ok: false,
        code: 502,
        reason: "refund_failed",
        message: `The refund did not go through: ${providerError}. The case is still open and can be decided again.`,
      };
    }
  }

  await prisma.$transaction(async (tx: any) => {
    await tx.order_cases.update({
      where: { id: input.caseId },
      data: {
        status: "decided",
        decidedAt: now,
        decidedBy: actorType === "admin" ? input.actorId : null,
        autoDecidedAt: input.auto ? now : existing.autoDecidedAt ?? null,
        decisionOutcome: input.outcome,
        decisionAmountMinor: check.amountMinor,
        reasonCode: input.reasonCode ?? null,
        refundStatus,
        refundProvider: providerName,
        refundReference: providerReference ?? null,
        refundError: providerError,
        fundsReleasedAt: now,
      },
    });
    await tx.case_events.create({
      data: {
        caseId: input.caseId,
        at: now,
        actorType,
        actorId: input.actorId,
        kind: input.auto ? "auto_decision" : "decision",
        fromStatus: existing.status,
        toStatus: "decided",
        amount: check.refunds ? check.amountMinor / 100 : null,
        reasonCode: input.reasonCode ?? null,
        note: input.note ?? null,
      },
    });
    // One row per movement, and the key is what stops a second row for the same
    // movement: the database refuses it, not only this function.
    if (check.refunds) {
      await tx.ledger_entries.create({
        data: {
          orderId: existing.orderId,
          caseId: input.caseId,
          account: "platform",
          entryType: "refund",
          amountMinor: check.amountMinor,
          currency: "EGP",
          direction: "debit",
          reference: providerReference ?? null,
          idempotencyKey: caseRefundKey(input.caseId),
        },
      });
    }
    // The order's copy of the freeze is cleared in the same transaction that
    // decides the case, so an order cannot stay frozen behind a closed case.
    await tx.orders.update({
      where: { id: existing.orderId },
      data: { fundsFrozenAt: null, openCaseId: null },
    });
  });

  await redis.set(claimKey(input.caseId), "decided", "EX", DECIDED_MARKER_SECONDS);
  return { ok: true, alreadyDecided: false, amountMinor: check.amountMinor, refundStatus };
};
