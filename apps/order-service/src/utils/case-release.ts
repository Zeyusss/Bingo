// Row 693, the release half: the money an order's cases were holding is released
// once, when the last open case closes.
//
// Written inside the caller's transaction rather than in a job, because a job
// that read "no open cases" and then wrote would be reading a state another
// transaction can change underneath it. The one path on this tree that closes a
// case is `decideCase`, and it runs the release in the transaction that closed
// the case and cleared the order's mark, so the count and the write see the same
// rows.
//
// "Last" is counted, not stored. A stored count on the order would need every
// path that opens, decides or reopens a case to maintain it, and one miss would
// hold an order for ever or release it early with nothing that repairs it. The
// statuses counted are the two that mean a case is still being worked: a decided
// row is not holding anything, and `closed` - which the transition table allows
// but no code in this tree writes - is treated the same way, so a row in it
// cannot hold an order for ever either.
//
// The release is once per order, not once per case cycle. After a release the
// order is unfrozen and case-free, so a new case can open on it and freeze it
// again; a per-cycle release would then pay the same earning twice, and the
// seller's earning is one ledger row per order.
//
// Nothing is written when the earning is unknown. Writing a zero there would say
// the seller is owed nothing, which is the direction that must never happen: the
// fee marker is what separates a waived commission from a fee write that never
// landed.
import { unset } from "@packages/libs/mongo/unset";
import { orderMoneyOf } from "@packages/utils/order-money";

export type ReleaseOutcome =
  | { released: true; amountMinor: number; reason: "released" }
  | { released: false; amountMinor: 0; reason: "cases_open" | "order_missing" | "already_released" | "earning_unknown" };

/** The two case statuses that mean a case is still holding the order. */
export const HOLDING_CASE_STATUSES = ["open", "awaiting_seller"] as const;

/** The guard that makes the release once per order, for any model of the write. */
export const notYetReleasedWhere = () => unset("releasedMinor");

export const releaseOrderMoneyIfLastCaseClosed = async (input: {
  tx: any;
  orderId: string;
  caseId: string;
  now: Date;
}): Promise<ReleaseOutcome> => {
  const stillOpen = await input.tx.order_cases.count({
    where: { orderId: input.orderId, status: { in: [...HOLDING_CASE_STATUSES] } },
  });
  if (Number(stillOpen) > 0) return { released: false, amountMinor: 0, reason: "cases_open" };

  const order = await input.tx.orders.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      total: true,
      paymentMethod: true,
      platformFeeMinor: true,
      platformFeeRecordedAt: true,
      refundedMinor: true,
      refundStatus: true,
      refundUnattributedAt: true,
      releasedMinor: true,
    },
  });
  if (!order) return { released: false, amountMinor: 0, reason: "order_missing" };
  if ((order as any).releasedMinor !== null && (order as any).releasedMinor !== undefined) {
    return { released: false, amountMinor: 0, reason: "already_released" };
  }

  const money = orderMoneyOf(order as any);
  if (money.sellerEarning === null) return { released: false, amountMinor: 0, reason: "earning_unknown" };
  const amountMinor = Math.round(money.sellerEarning * 100);
  if (!Number.isFinite(amountMinor) || amountMinor < 0) {
    return { released: false, amountMinor: 0, reason: "earning_unknown" };
  }

  // The count is read: a second release, from a retry or from another case that
  // closed in the same breath, matches nothing rather than writing over the first.
  const taken = await input.tx.orders.updateMany({
    where: { id: input.orderId, AND: [notYetReleasedWhere()] },
    data: { releasedMinor: amountMinor, releaseNumber: 1 },
  });
  if (taken?.count !== 1) return { released: false, amountMinor: 0, reason: "already_released" };

  await input.tx.case_events.create({
    data: {
      caseId: input.caseId,
      at: input.now,
      actorType: "system",
      kind: "release_recorded",
      amountMinor,
    },
  });
  return { released: true, amountMinor, reason: "released" };
};
