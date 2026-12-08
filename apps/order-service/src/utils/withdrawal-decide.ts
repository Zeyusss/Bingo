// Performing a withdrawal decision: the compare-and-set, and the debit it writes.
//
// The rule that decides what is legal lives in packages/utils/seller-withdrawal-decision.ts
// and touches no database. This file does the two things a rule cannot: it claims the row
// with a conditional update on the state the rule read, so two people pressing the same
// button produce one transition, and on `pay` it writes the ledger debit in the same
// transaction as the status - a row that says paid with no debit is a payout the wallet
// never counts, and a debit with no paid row is money taken twice on the next attempt.
import prisma from "@packages/libs/prisma";
import { SELLER_ENTRY, SELLER_LEDGER_ACCOUNT } from "@packages/utils/seller-ledger";
import {
  decideWithdrawal,
  type WithdrawalAction,
  type WithdrawalDecisionInput,
} from "@packages/utils/seller-withdrawal-decision";

export type DecideWithdrawalOutcome =
  | { ok: true; withdrawal: Record<string, any> }
  | { ok: false; reason: "refused"; status: number; message: string }
  | { ok: false; reason: "lost-claim" };

export type DecideWithdrawalRequest = {
  id: string;
  action: WithdrawalAction;
  actor: "seller" | "admin";
  /** The seller or admin taking the decision, when the caller knows it. */
  actorId?: string | null;
  note?: string | null;
  settledMinor?: number | null;
  payoutReference?: string | null;
  settlementExpectation?: string | null;
  customerBearsFees?: boolean | null;
  now?: Date;
};

/** The ledger key of a payout's debit. One request, one debit, however many retries. */
export const withdrawalLedgerKey = (id: string): string => `withdrawal:${id}`;

export const decideWithdrawalById = async (
  request: DecideWithdrawalRequest,
  client: any = prisma,
): Promise<DecideWithdrawalOutcome> => {
  const row = await client.withdrawal_requests.findUnique({ where: { id: request.id } });
  if (!row) {
    return { ok: false, reason: "refused", status: 404, message: "That request does not exist." };
  }

  const input: WithdrawalDecisionInput = {
    action: request.action,
    status: String(row.status ?? ""),
    now: request.now ?? new Date(),
    amountMinor: Number(row.amountMinor),
    actor: request.actor,
    decidedBy: request.actorId ?? null,
    note: request.note ?? null,
    settledMinor: request.settledMinor ?? null,
    payoutReference: request.payoutReference ?? null,
    settlementExpectation: request.settlementExpectation ?? null,
    customerBearsFees: request.customerBearsFees ?? null,
  };

  const decision = decideWithdrawal(input);
  if (!decision.ok) {
    return { ok: false, reason: "refused", status: decision.status, message: decision.message };
  }

  if (request.action !== "pay") {
    const claimed = await client.withdrawal_requests.updateMany({
      where: { id: request.id, status: decision.from },
      data: decision.update,
    });
    if (claimed?.count !== 1) return { ok: false, reason: "lost-claim" };
    const after = await client.withdrawal_requests.findUnique({ where: { id: request.id } });
    return { ok: true, withdrawal: after as Record<string, any> };
  }

  // The pay transition: the debit is what the rail paid, keyed per request, and it is
  // written under the same conditional claim as the status, so the two cannot disagree.
  const settled = Number(decision.update.settledMinor);
  try {
    const paid = await client.$transaction(async (tx: any) => {
      const claimed = await tx.withdrawal_requests.updateMany({
        where: { id: request.id, status: decision.from },
        data: decision.update,
      });
      if (claimed?.count !== 1) return null;
      await tx.ledger_entries.create({
        data: {
          orderId: null,
          shopId: String(row.shopId),
          account: SELLER_LEDGER_ACCOUNT,
          entryType: SELLER_ENTRY.withdrawal,
          amountMinor: settled,
          direction: "debit",
          memo: `Withdrawal paid to ${String(row.methodMasked ?? "your destination")}`,
          idempotencyKey: withdrawalLedgerKey(request.id),
        },
      });
      return tx.withdrawal_requests.findUnique({ where: { id: request.id } });
    });
    if (!paid) return { ok: false, reason: "lost-claim" };
    return { ok: true, withdrawal: paid as Record<string, any> };
  } catch (error: any) {
    // The debit is already written under this key: a second pay of the same request. The
    // row is not approved any more, so the claim above would normally have refused it;
    // this arm is what covers the case where the first attempt wrote the debit and died
    // before its status landed.
    if (error?.code === "P2002" || error?.code === 11000) {
      const after = await client.withdrawal_requests.findUnique({ where: { id: request.id } });
      if (after && String(after.status) === "paid") return { ok: true, withdrawal: after };
      return { ok: false, reason: "lost-claim" };
    }
    throw error;
  }
};
