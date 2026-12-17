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
