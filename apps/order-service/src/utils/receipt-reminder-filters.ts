import { unset } from "@packages/libs/mongo/unset";
import { COD_METHOD_LABELS } from "@packages/utils/payment-method";

// The COD receipt sweep's page.
//
// The sweep does three things in one loop, all of them by the age of the
// delivery: a reminder at day five, an automatic confirmation at day seven, and
// nothing at all before day five. The page used to be read with no ordering and a
// take of a hundred, so the database chose which hundred of every COD delivery
// ever made it returned - and an order at day eight could sit outside that page
// for good while the run recorded success. Nothing in the loop could fix it,
// because the age bands are applied after the read.
//
// Ordering by deliveredAt ascending is what makes the page age-ordered, which is
// the order the work is in: the oldest delivery leads it, and an order leaves the
// set when it is confirmed, so the head of the page moves forward on its own. The
// tiebreak is stated rather than left to the database, for the reason the
// abandoned sweep's rotation gives: where a missing value sorts is its rule, not
// ours, and the filter already excludes a delivery with no date.
export const RECEIPT_SWEEP_PAGE = 100;

/** The orders the receipt sweep looks at: COD, still unpaid, delivered, undisputed. */
export const receiptSweepWhere = () => ({
  paymentMethod: { in: [...COD_METHOD_LABELS] },
  status: "Pending",
  deliveryStatus: "Delivered",
  deliveredAt: { not: null },
  // A dispute opened after the delivery stops both the reminder and the automatic
  // confirmation, so it has to be in the page filter as well as in the claims.
  // Through unset(): the column is optional, and an order that never carried one
  // has it absent rather than null.
  AND: [unset("deliveryDisputedAt")],
});

/** The page itself: oldest delivery first, at most a hundred of them. */
export const receiptSweepQuery = () => ({
  where: receiptSweepWhere(),
  orderBy: { deliveredAt: "asc" as const },
  take: RECEIPT_SWEEP_PAGE,
});
