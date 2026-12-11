import prisma from "@packages/libs/prisma";
import { SELLER_LEDGER_ACCOUNT } from "@packages/utils/seller-ledger";
import { readShopLedger, type LedgerRowForBalance } from "./seller-ledger-write";
import { findLedgerRowsWithoutCreatedAt, isConversionFailure, type LedgerGap } from "./seller-ledger-malformed";

/**
 * The shop-ledger read, for callers that have to survive a row the database can hand them
 * and Prisma cannot convert.
 *
 * `ledger_entries.createdAt` is required, so a row written without one (a hand edit, a
 * migration that ran the wrong way, a client that bypassed the default) makes the whole read
 * throw `P2032` - "Error converting field createdAt of expected non-nullable type DateTime,
 * found incompatible value". Every caller then lost the shop's entire ledger, and the seller
 * saw a 500 on the screen that shows them their money.
 *
 * It lives in its own module so the callers' existing test doubles for `seller-ledger-write`
 * keep working: on a healthy ledger this is one call to `readShopLedger` and nothing else.
 */

/**
 * The ledger read, with the rows it could not convert named instead of thrown.
 *
 * The read is the same one and runs on the caller's own client, so a caller inside a
 * transaction still reads what that transaction sees. A ledger that converts cleanly costs
 * exactly what it cost before: one query, no gap.
 */
export const readShopLedgerWithGaps = async (
  shopId: string,
  options: { limit?: number } = {},
  client: any = prisma,
): Promise<{ rows: LedgerRowForBalance[]; gap: LedgerGap }> => {
  try {
    return { rows: await readShopLedger(shopId, options, client), gap: { count: 0, ids: [] } };
  } catch (error) {
    if (!isConversionFailure(error)) throw error;
    const gap = await findLedgerRowsWithoutCreatedAt(shopId, client);
    if (gap.count === 0) throw error;
    const rows = ((await client.ledger_entries.findMany({
      where: { account: SELLER_LEDGER_ACCOUNT, shopId, id: { notIn: gap.ids } },
      select: {
        orderId: true,
        entryType: true,
        direction: true,
        amountMinor: true,
        availableAt: true,
        memo: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
      ...(options.limit ? { take: options.limit } : {}),
    })) as LedgerRowForBalance[]);
    return { rows, gap };
    }
};
