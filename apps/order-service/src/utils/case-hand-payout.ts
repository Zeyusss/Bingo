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

export const handPayoutRecordedForCase = async (caseId: string): Promise<boolean> => {
  const row = await prisma.ledger_entries.findFirst({
    where: { caseId, entryType: HEADLINE_CASH_ENTRY, direction: LEDGER_DIRECTION.debit },
    select: { id: true },
  });
  return row !== null;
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
 * The transfer reference the person recorded with a hand payout, or null.
 *
 * The admin dialog tells the person the reference is "recorded with the payout", and the route
 * refuses a payout without one - but until now nothing read it back: it is written to
 * `ledger_entries.reference` and no screen selected that column, so the one string that proves the
 * money left the platform was unreachable an hour after it was typed.
 *
 * Read off the same row `handPayoutRecordedForCase` counts, so a screen cannot say "paid by hand"
 * from one fact and print a reference from another. Null is a real answer and the caller says so in
 * words: a row written before the reference was required has none, and an absent reference on a cash
 * refund is itself worth seeing.
 */
export const handPayoutReferenceForCase = async (caseId: string): Promise<string | null> => {
  const row = await prisma.ledger_entries.findFirst({
    where: { caseId, entryType: HEADLINE_CASH_ENTRY, direction: LEDGER_DIRECTION.debit },
    select: { reference: true },
  });
  const reference = (row as { reference?: string | null } | null)?.reference;
  return reference ? String(reference) : null;
};
