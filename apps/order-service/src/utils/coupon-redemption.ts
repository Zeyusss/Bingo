/**
 * The identity of a coupon redemption, as one string.
 *
 * `coupon_redemptions` has no unique key, and both of its siblings do: `coupon_user_usage`
 * on (couponId, userId) and `coupon_claims` on (sessionId). So two completions of the same
 * order, or a completion racing the undo of that order's cancellation, can write two rows
 * for one use. Every reader that counts rows counts that as two uses: the per-user limit
 * counts redemptions, and the usage reconcile groups by them.
 *
 * One field rather than a compound unique on (orderId, userId, couponId), because a
 * redemption does not always have an order to be unique on. Where it has none, the claim
 * it was written for is the identity that stands in for one, and a compound key with a
 * null member constrains nothing.
 *
 * The key is derived, never generated. Two writers that mean the same use have to compute
 * the same string, or the column only records that somebody wrote a row.
 */
import type { Prisma } from "@prisma/client";
export const redemptionDedupeKey = (input: {
  couponId: string;
  userId: string;
  orderId?: string | null;
  sessionId?: string | null;
}): string => {
  // `o:` for an order, `s:` for the claim that stands in for one. An order id is an
  // ObjectId and a claim id a crypto.randomUUID(), so the two never look alike, and
  // neither can contain the separator.
  const holder = input.orderId ? `o:${input.orderId}` : `s:${input.sessionId ?? ""}`;
  return `${holder}|u:${input.userId}|c:${input.couponId}`;
};

/**
 * Is this use already on record?
 *
 * The read is the refusal, and it has to be, because a duplicate key cannot be caught
 * where these writes happen: both callers are inside a MongoDB transaction, and a
 * duplicate key aborts the whole transaction rather than raising something the caller can
 * carry on from - the same reason the allowance document is created before the checkout
 * transaction opens rather than inside it (coupon-claim.ts:260-264).
 *
 * So the row is looked for first, by the key and, for a row written before the column
 * existed, by the triple the key is derived from. A hit means the counter and the
 * allowance were already moved for this use, and the caller must take neither again.
 */
export const redemptionAlreadyRecorded = async (input: {
  tx: Prisma.TransactionClient;
  couponId: string;
  userId: string;
  dedupeKey: string;
  orderId?: string | null;
}): Promise<boolean> => {
  const existing = await input.tx.coupon_redemptions.findFirst({
    where: input.orderId
      ? {
          OR: [
            { dedupeKey: input.dedupeKey },
            { orderId: input.orderId, userId: input.userId, couponId: input.couponId },
          ],
        }
      : { dedupeKey: input.dedupeKey },
    select: { id: true },
  });
  return Boolean(existing);
};
