// Whether the order carries a chargeback the shop has not won.
//
// Three doors refused on `orders.refundStatus` alone while the sentence at one of them claimed the
// order was "being refunded or under a payment dispute". The dispute half had no read behind it, and
// the window is real rather than theoretical: on a closed dispute the decision is committed to
// `chargeback_disputes` before the order writes that carry it land, so a throw, a timeout or a crash
// between the two leaves the dispute row saying lost while `refundStatus` is still null - and the
// parcel ships until the sweep repairs the column. The dispute row is the earliest committed fact of
// the dispute and it survives exactly the failures the column does not, so it is what the guard reads.
//
// A won dispute does not block. The win arm clears the order's status in the same write, and the money
// went back to the shop rather than out of it. Every other state - `open`, `lost`, `closed_other` - is
// a dispute the bank is still owed an answer on, or one it has already answered against the shop.
//
// `needsReconciliationAt` is deliberately not read: it is written in the same update as
// `refundStatus`, so it is blind in precisely the window this exists for.
//
// The read fails closed by throwing. A caller that cannot tell whether the order is disputed must not
// go on to move goods or mail a buyer, and the route's own error answer refuses both.
import type { Prisma } from "@prisma/client";

type DisputeClient = Pick<Prisma.TransactionClient, "chargeback_disputes">;

/**
 * The `where` this module reads the dispute table with, exported so a case can assert the predicate
 * itself rather than the boolean it produces: `state: { not: "won" }` is the whole claim.
 */
export const liveDisputeWhere = (orderId: string) => ({
  orderId,
  state: { not: "won" },
});

/** Whether the order carries a dispute that is still owed an answer, or one answered against it. */
export const orderHasLiveDispute = async (
  client: DisputeClient,
  orderId: string,
): Promise<boolean> => {
  const live = await client.chargeback_disputes.findFirst({
    where: liveDisputeWhere(orderId),
    select: { id: true },
  });
  return Boolean(live);
};
