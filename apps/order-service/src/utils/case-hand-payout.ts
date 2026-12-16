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
