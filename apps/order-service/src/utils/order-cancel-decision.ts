// Whether a decided case still stands against cancelling its order.
//
// The defect: the cancel route's only case guard read the order's open-case mark, and the
// decision itself is what clears that mark, so on a decided order it was always silent. The
// buyer could cancel, the refund went out under the cancel route's own key, and an operator's
// decision to keep the money - or to owe a replacement - was undone by a button.
//
// Two shapes were tried and one holds. A mark on the order cannot answer this: a single slot
// records only the last decision, so two kept-money decisions share it, and any clear keyed on
// a reopen wipes a decision that still stands. What the guard actually asks is "does any
// decided case still stand against this cancel", and the case rows are the only thing that can
// answer it - so it is recomputed here, inside the same transaction as the claim, and there is
// no state to keep in sync.
//
// A case stops standing when a payout of ours is proven against that decision's own key. No
// case status or amount proves it: `refundSettledMinor` lives on the order and is cumulative
// across cases, `manual_pending` is an obligation rather than a payment, and `manual_settled`
// is written for a real hand payout, for a bank loss with nothing paid, and for two
// already-paid closes. The proof is a positive platform debit in ledger_entries at the
// decision's key (`case-refund-<caseId>[-<generation>]`) or at `${key}-settled`, which is what
// a provider refund and a hand payout each write. So where the proof is missing the answer is
// refuse, and a row whose attribution cannot be established is a reconciliation question
// rather than a permission.
import type { Prisma } from "@prisma/client";
import { caseGeneration, caseRefundKey, cancelRefusedByDecisionSentence } from "./case-rules";

/** What the cancel is told, or null when nothing decided still stands against it. */
export type StandingDecisionRefusal = { message: string; caseId: string } | null;

type Readable = Pick<Prisma.TransactionClient, "order_cases" | "ledger_entries">;

const DECIDED = ["decided", "closed"] as const;

/**
 * The decision's own key, the one its payout is recorded under.
 *
 * `refundKey` is what the decision stored on the case and is preferred: it is the key the
 * money was actually moved with. The derived key covers rows written before that field
 * existed, and the generation is what tells one reopen round from the next.
 */
const payoutKeysFor = (orderCase: {
  id: string;
  refundKey?: string | null;
  reopenedAt?: Date | string | null;
}): string[] => {
  const key = orderCase.refundKey || caseRefundKey(String(orderCase.id), caseGeneration(orderCase.reopenedAt));
  return [key, `${key}-settled`];
};

/** A positive platform debit under one of this decision's keys is a payout of ours. */
const payoutProved = async (client: Readable, keys: string[]): Promise<boolean> => {
  const debit = await client.ledger_entries.findFirst({
    where: {
      idempotencyKey: { in: keys },
      account: "platform",
      direction: "debit",
      entryType: { in: ["refund", "cod_settlement"] },
      amountMinor: { gt: 0 },
    },
    select: { id: true },
  });
  return Boolean(debit);
};

/**
 * Does a decided case on this order still stand against cancelling it?
 *
 * Read on the caller's own client, so a claim asks the question in the transaction it writes
 * in rather than against a read taken before it. The latest decision on the order decides the
 * sentence; every standing case is checked, because a second decision that paid nothing is the
 * same refusal as the first.
 */
export const standingDecisionRefusal = async (
  client: Readable,
  orderId: string,
): Promise<StandingDecisionRefusal> => {
  const cases = await client.order_cases.findMany({
    where: { orderId, status: { in: [...DECIDED] } },
    orderBy: [{ decidedAt: "desc" }, { id: "desc" }],
    select: { id: true, status: true, decisionOutcome: true, refundKey: true, reopenedAt: true },
  });
  for (const orderCase of cases) {
    if (await payoutProved(client, payoutKeysFor(orderCase))) continue;
    return {
      message: cancelRefusedByDecisionSentence(orderCase.decisionOutcome),
      caseId: String(orderCase.id),
    };
  }
  return null;
};
