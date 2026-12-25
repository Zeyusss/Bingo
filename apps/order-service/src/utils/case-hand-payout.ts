// Whether a person paid this case's refund back by hand.
//
// The case's own `refundStatus` cannot answer it. Three writers set `manual_settled` and two of them
// pay nobody - the lost-chargeback close and the provider-paid close - so a surface that reads the
// case state alone claims a payout that never happened (row 2617). The one fact that separates them
// is the `cod_settlement` debit the settle route writes in the same transaction that settles the case
// (case-decision.ts), and this asks the ledger for it.
//
// One function rather than a query per reader: the admin's case panel, the admin's order card and the
// buyer's two screens all name a payer from this answer, and a second copy of the where clause is how
// two screens come to ask the ledger two different questions.
import prisma from "@packages/libs/prisma";
import { LEDGER_DIRECTION } from "@packages/utils/seller-ledger";
import { HEADLINE_CASH_ENTRY } from "./order-headline";

export type HandPayoutRecordedFacts = {
  /** Whether the ledger carries a payout row at all - the answer the boolean reader below returns. */
  recorded: boolean;
  /** What those rows add up to, in minor units. 0 when there are no rows. */
  minor: number;
};

/**
 * The ledger's answer about a hand payout on this case, in one read: whether a person paid, and how
 * much.
 *
 * Both answers come out of one query on purpose. The panel's sentence names a figure beside the word,
 * and a second query would let the word and the figure answer two different questions - the shape
 * this exists to remove rather than to move, and the reason the where clause below is written once
 * (row 2617's rule).
 *
 * `recorded` is row existence and not `minor > 0`: every reader that came before asked whether the
 * row was there, and a debit of nothing would still be the platform recording a payout.
 */
export const handPayoutRecordedFactsForCase = async (caseId: string): Promise<HandPayoutRecordedFacts> => {
  const total = await prisma.ledger_entries.aggregate({
    where: { caseId, entryType: HEADLINE_CASH_ENTRY, direction: LEDGER_DIRECTION.debit },
    _sum: { amountMinor: true },
    _count: { _all: true },
  });
  return {
    recorded: (total?._count?._all ?? 0) > 0,
    minor: total?._sum?.amountMinor ?? 0,
  };
};

export const handPayoutRecordedForCase = async (caseId: string): Promise<boolean> =>
  (await handPayoutRecordedFactsForCase(caseId)).recorded;

/**
 * The reference the hand payout for this case was recorded with, or null when that row carries none.
 *
 * The reference is the only thing tying the ledger row to a bank statement, and the settle route
 * refuses a payout of money with no reference - so a row written by today's route always has one.
 * Rows recorded before that refusal existed do not, and null is an answer rather than an absence: an
 * absent reference on a cash refund is a fact a person reconciling the transfer needs to see, not a
 * gap to leave blank.
 *
 * Read off the same where clause `handPayoutRecordedForCase` counts, so a screen cannot say "paid by
 * hand" from one fact and print a reference from another.
 */
export const handPayoutReferenceForCase = async (caseId: string): Promise<string | null> => {
  const row = await prisma.ledger_entries.findFirst({
    where: { caseId, entryType: HEADLINE_CASH_ENTRY, direction: LEDGER_DIRECTION.debit },
    select: { reference: true },
  });
  return row?.reference ?? null;
};

/**
 * Whether a person paid *this order* back by hand, read from the platform's own debit.
 *
 * The case-level question above cannot answer the order-level one: its where clause matches the case
 * the transfer settled, and the route that closes a second case needs to know the order carries a
 * hand payout at all, because that transfer is matched to the order rather than to a case. So the
 * where clause lives here once and both readers pass the client they are in - the route passes its
 * transaction, the admin's case read passes the module client - rather than the two writing the same
 * query twice and drifting apart.
 */
export const handPayoutRecordedForOrder = async (
  db: { ledger_entries: { findFirst: (args: any) => Promise<any> } },
  orderId: string,
): Promise<boolean> => {
  const row = await db.ledger_entries.findFirst({
    where: {
      orderId,
      account: "platform",
      entryType: HEADLINE_CASH_ENTRY,
      direction: LEDGER_DIRECTION.debit,
    },
    select: { id: true },
  });
  return row !== null;
};

/**
 * The memo a hand settle left on this order, or why the read could not say.
 *
 * The order-level route (`settleManualOrderRefund`) writes one memo, and only on the arm where a
 * person recorded a payout on a refund the provider could not be read for and this request read the
 * provider itself (`orders.ts`, the `unverifiedAcknowledged` ledger row). It is the only record of
 * what the provider answered at the moment the money was handed over, and until this read nothing
 * selected it: the record existed for whoever could query the database.
 *
 * Three states, and the third is not an absence. `none` covers both the ordinary hand settle, which
 * writes no memo, and an order with no hand refund at all - on a normal row the column is absent, so
 * the screen says nothing rather than "no memo was recorded", which would turn the ordinary case into
 * an accusation. `read_failed` is named for what happened: the ledger read threw, and a caller that
 * rendered it as `none` would print a clean ordinary row over a question nobody answered - the shape
 * this file's own reference read was filed for.
 */
export type HandPayoutMemo =
  | { state: "recorded"; memo: string }
  | { state: "none" }
  | { state: "read_failed" };

/**
 * The memo on the order's own hand-refund row, read through the client it is given.
 *
 * The same where clause as `handPayoutRecordedForOrder` above, because it is the same row: the
 * question is not "is there a memo" but "what does the payout this order records say". A row with no
 * memo is `none` - the settle wrote none - and only a read that threw is `read_failed`.
 */
export const handPayoutMemoForOrder = async (
  db: { ledger_entries: { findFirst: (args: any) => Promise<any> } },
  orderId: string,
): Promise<HandPayoutMemo> => {
  try {
    const row = await db.ledger_entries.findFirst({
      where: {
        orderId,
        account: "platform",
        entryType: HEADLINE_CASH_ENTRY,
        direction: LEDGER_DIRECTION.debit,
      },
      select: { memo: true },
    });
    const memo = typeof row?.memo === "string" ? row.memo.trim() : "";
    return memo ? { state: "recorded", memo } : { state: "none" };
  } catch {
    return { state: "read_failed" };
  }
};
