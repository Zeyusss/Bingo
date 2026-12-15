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
import {
  caseGeneration,
  caseRefundKey,
  caseStanding,
  cancelRefusedByDecisionSentence,
  cancelRefusedUnreadableCaseSentence,
  cancelRefusedUnverifiedSentence,
} from "./case-rules";
import { readDecidedCases } from "./order-case-rows";

/** What the cancel is told, or null when nothing decided still stands against it. */
export type StandingDecisionRefusal = { message: string; caseId: string } | null;

type Readable = Pick<Prisma.TransactionClient, "order_cases" | "ledger_entries">;

// The pair this route asks, and the outcomes it may never overrule, are both read from
// case-rules.ts: `caseStanding` is the one place a case row is read, so the drain in
// refund-obligations.ts and this route cannot come apart on what a decided case means (row 726).
//
// Two of its fields are asked here, and both in the refusing direction. `decided` selects the
// rows this route has anything to say about, and `unclassified` refuses: a row whose status
// nobody has classified is not decided, so it would never reach the loop below and this route
// would allow the cancel while the drain - which asks `owns` - held the same row. A payout proves
// something was recorded, never that such a row kept nothing, so the refusal does not go through
// `payoutProved` at all.

/**
 * The decision's own key, the one its payout is recorded under.
 *
 * The stored `refundKey` is preferred, because it is the key the money actually moved with -
 * but only while it is this generation's key. A reopened case is a second decision about the
 * same order, and a stored key that names an earlier round would let that round's payout answer
 * for this one, so a stored key that is not the key this generation derives is not used: the
 * derived one is, and a movement recorded only under the stale key then fails to prove a payout
 * here. That is the refusing direction, and the stale key is a row for a person to look at
 * rather than a permission. The derived key also covers rows written before the field existed.
 *
 * Neither key is trusted on its own: the ledger read below binds the order and the case too, so
 * a wrong key can only fail to match a movement of this case, never match another case's.
 */
const payoutKeysFor = (orderCase: {
  id: string;
  refundKey?: string | null;
  reopenedAt?: Date | string | null;
}): { primary: string; settled: string } => {
  const derived = caseRefundKey(String(orderCase.id), caseGeneration(orderCase.reopenedAt));
  const stored = orderCase.refundKey ? String(orderCase.refundKey) : "";
  const primary = stored && stored === derived ? stored : derived;
  return { primary, settled: `${primary}-settled` };
};

/**
 * Is a payout of ours recorded against this case, at one of its two keys?
 *
 * Bound to the order and the case, and to the movement each key means: a provider refund lands
 * at the decision's key and a hand payout settles at its `-settled` sibling. Matching either
 * type at either key would let a movement that is not this decision's authorize this case.
 */
const payoutProved = async (
  client: Readable,
  orderId: string,
  orderCase: { id: string; refundKey?: string | null; reopenedAt?: Date | string | null },
): Promise<boolean> => {
  const keys = payoutKeysFor(orderCase);
  const debit = await client.ledger_entries.findFirst({
    where: {
      orderId,
      caseId: String(orderCase.id),
      account: "platform",
      direction: "debit",
      amountMinor: { gt: 0 },
      // Two shapes, and each says what kind of movement it is. A provider refund is the row at
      // the decision's own key. A row only at the `-settled` sibling is a hand settlement - the
      // cash an operator paid out - and it is proof here only because it is bound to this order
      // and this case at that key and carries the settlement entry type; it can never stand in
      // for a provider refund, and a movement that is not this decision's matches neither.
      OR: [
        { idempotencyKey: keys.primary, entryType: "refund" },
        { idempotencyKey: keys.settled, entryType: "cod_settlement" },
      ],
    },
    select: { id: true },
  });
  return Boolean(debit);
};

/**
 * Does a decided case on this order still stand against cancelling it?
 *
 * Read on the caller's own client, so a claim asks the question in the transaction it writes
 * in. A protected outcome blocks on its own; any other decision blocks unless a payout of ours
 * is recorded against that same case. The loop walks the decisions newest first and stops at the
 * first one that still stands, so the sentence and the refusal always name the same case.
 *
 * The read is a snapshot, not a predicate lock, and this does not make it one: what serializes
 * a cancel against a competing decision is the write both of them make. The decision's own
 * transaction pins the case row on its status and `decidedAt` and the order's money mark, and
 * the cancellation claim pins the order on its delivery step and `unset("refundStatus")`; two
 * writers that touch the same order row in one snapshot conflict, the loser aborts with P2034,
 * and the cancel route retries it once and then answers 409.
 */
export const standingDecisionRefusal = async (
  client: Readable,
  orderId: string,
): Promise<StandingDecisionRefusal> => {
  let cases: Array<{
    id: string;
    status: string;
    decisionOutcome?: string | null;
    refundKey?: string | null;
    reopenedAt?: Date | string | null;
  }>;
  try {
    // Both types the column holds, newest decision first: a decided case whose orderId is a
    // plain string is invisible to the typed filter, and this read is what decides whether a
    // cancel is refused. The statuses asked for are this route's own table, which is why the
    // predicate is here and the match is not.
    // The rows carry these fields; the reader hands back the row as the database returned it,
    // so the shape is asserted here rather than narrowed field by field in the reader.
    cases = (await readDecidedCases(client, orderId, (row) => {
      const standing = caseStanding(row);
      return standing.decided || standing.unclassified;
    })) as Array<{
      id: string;
      status: string;
      decisionOutcome?: string | null;
      refundKey?: string | null;
      reopenedAt?: Date | string | null;
    }>;
  } catch (e) {
    // A read that failed is not a read that found nothing. The cancel is refused rather than
    // allowed, because allowing it is the direction that pays money out - but the refusal says
    // what is true, which is that the question could not be answered. It does not claim a case
    // was decided: the read established nothing about this order either way, and telling a
    // buyer their case was decided when no case was read is a sentence they cannot act on.
    return { message: cancelRefusedUnverifiedSentence(), caseId: "" };
  }
  for (const orderCase of cases) {
    const standing = caseStanding(orderCase);
    // A row nothing can read decides nothing: `keepsMoney` is false for it by construction, so
    // asked any other way this row would fall through to the payout check and allow the cancel.
    // The sentence says a person has to look at the case, not that the check failed: the row was
    // read, and reading it again answers the same thing for ever. The order has not moved - this
    // route refuses before it writes anything - so the reassurance stays.
    if (standing.unclassified) {
      return { message: cancelRefusedUnreadableCaseSentence(), caseId: String(orderCase.id) };
    }
    // `no_refund` kept the order's money and `replacement` owes goods instead of money: a debit
    // proves something was recorded, never that a full refund is permitted now. So these block on
    // the outcome alone, and no payout can talk them out of it.
    const protectedOutcome = standing.keepsMoney;
    if (protectedOutcome) {
      return { message: cancelRefusedByDecisionSentence(orderCase.decisionOutcome), caseId: String(orderCase.id) };
    }
    if (await payoutProved(client, orderId, orderCase)) continue;
    return {
      message: cancelRefusedByDecisionSentence(orderCase.decisionOutcome),
      caseId: String(orderCase.id),
    };
  }
  return null;
};
