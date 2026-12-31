import prisma from "@packages/libs/prisma";
import { walletBalanceOf } from "@packages/utils/seller-ledger";
import { COUNTED_TOWARD_CAPS, withdrawalWaitSplitOf } from "@packages/utils/seller-withdrawal";
import {
  heldMinorForShop,
  reservedRefundHoldMinorForShop,
  readShopLedger,
} from "./seller-ledger-write";
import type { ShopWalletFigures } from "./withdrawal-queue-figures";
import { pendingRequestRowsFor } from "./withdrawal-request-rows";

/**
 * What a shop holds right now, in the same terms the seller's own screen uses.
 *
 * The subtraction itself is not repeated here: `walletBalanceOf` is the one place a balance is
 * derived, and this only gathers the three facts it needs beyond the ledger rows - what a case
 * is holding, what refunds have reserved, and what the seller has already asked for and nobody
 * has decided. Both this and the seller's wallet route call that function with those facts, so
 * the admin's figure and the seller's figure cannot drift apart.
 *
 * Read-only and per shop. A caller with a page of rows reads each distinct shop once, never
 * once per row.
 */
export const shopWalletFigures = async (shopId: string): Promise<ShopWalletFigures> => {
  const [rows, heldMinor, refundReservedMinor, pendingRequests] = await Promise.all([
    readShopLedger(shopId),
    heldMinorForShop(shopId),
    reservedRefundHoldMinorForShop(shopId),
    // The requests the shop has already made, whichever way their `shopId` is stored: a typed
    // filter is cast to an ObjectId before it is sent, so a string-keyed request was invisible -
    // and these rows are subtracted from what the wallet offers, which means offering money the
    // shop has already asked for a second time.
    pendingRequestRowsFor(prisma, shopId, COUNTED_TOWARD_CAPS),
  ]);
  // One definition of what these rows sum to, shared with the seller's own route (row 1220):
  // the admin's figure and the seller's figure are the same subtraction.
  const pendingRequestMinor = withdrawalWaitSplitOf(pendingRequests as any[]).countedTowardCapsMinor;
  const balance = walletBalanceOf(rows, {
    now: new Date(),
    heldMinor,
    pendingRequestMinor,
    refundReservedMinor,
  });
  return {
    availableMinor: Math.max(0, balance.availableMinor),
    // The same figure the seller's own page reads, from the one definition in walletBalanceOf:
    // the admin row and the seller's screen cannot disagree about what a shop owes (row 1183).
    owedMinor: balance.owedMinor,
    heldMinor,
    pendingRequestMinor,
    refundReservedMinor,
  };
};
