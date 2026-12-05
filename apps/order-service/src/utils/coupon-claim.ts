// A coupon use that a checkout in progress holds.
//
// The per-user limit used to be checked only against coupon_redemptions, which
// are written when the money arrives, so several sessions could pass the same
// check together and every one of them kept the discount. A claim is written
// when the session is created and deleted on every way a session can end, so
// the limit is checked against the uses that are actually in flight.
//
// usedCount is left alone. It keeps counting redemptions, and a claim is
// counted against the global cap by adding the live claims to it: incrementing
// usedCount at checkout would put a number there the usage reconcile cannot
// explain, and that job would set it back down.

export const CLAIM_TTL_MS = 20 * 60 * 1000;

export type ClaimRefusal = "per-user" | "cap";

export type ClaimResult =
  | { ok: true; claimId: string; expiresAt: Date }
  | { ok: false; reason: ClaimRefusal };

const liveBefore = (now: number) => ({ expiresAt: { gt: new Date(now) } });

export const claimCouponForCheckout = async ({
  prisma,
  couponId,
  userId,
  sessionId,
  perUserLimit,
  maxUses,
  usedCount,
  now = Date.now(),
}: {
  prisma: any;
  couponId: string;
  userId: string;
  sessionId: string;
  perUserLimit?: number | null;
  maxUses?: number | null;
  usedCount?: number | null;
  now?: number;
}): Promise<ClaimResult> => {
  const expiresAt = new Date(now + CLAIM_TTL_MS);

  if (perUserLimit != null) {
    const [redeemed, held] = await Promise.all([
      prisma.coupon_redemptions.count({ where: { couponId, userId } }),
      // Its own claim does not count against it: a session asking again is
      // refreshing the use it already holds, not taking a second one.
      prisma.coupon_claims.count({
        where: { couponId, userId, ...liveBefore(now), NOT: { sessionId } },
      }),
    ]);
    if (Number(redeemed) + Number(held) >= perUserLimit) {
      return { ok: false, reason: "per-user" };
    }
  }

  if (maxUses != null) {
    const held = await prisma.coupon_claims.count({ where: { couponId, ...liveBefore(now) } });
    if (Number(usedCount ?? 0) + Number(held) >= maxUses) {
      return { ok: false, reason: "cap" };
    }
  }

  // One claim per session: a second checkout attempt in the same session
  // refreshes the claim it already holds instead of taking a second use.
  const claim = await prisma.coupon_claims.upsert({
    where: { sessionId },
    create: { couponId, userId, sessionId, expiresAt },
    update: { couponId, userId, expiresAt },
  });

  return { ok: true, claimId: String(claim?.id ?? sessionId), expiresAt };
};

// Every way a session can end calls this: replaced, expired, cancelled, failed,
// reversed. Deleting a claim that is not there is not an error - the sweep and
// the path that ends the session may both get there.
export const releaseCouponClaim = async ({
  prisma,
  sessionId,
}: {
  prisma: any;
  sessionId: string;
}): Promise<number> => {
  const removed = await prisma.coupon_claims.deleteMany({ where: { sessionId } });
  return Number(removed?.count ?? 0);
};

// The money arrived: the claim becomes the redemption the caller writes in the
// same transaction, so there is no moment when both exist.
export const convertCouponClaim = releaseCouponClaim;

// A session whose Redis key expired without any of the paths above running
// leaves a claim behind. Its own expiry is what clears it.
export const sweepExpiredCouponClaims = async ({
  prisma,
  now = Date.now(),
}: {
  prisma: any;
  now?: number;
}): Promise<number> => {
  const removed = await prisma.coupon_claims.deleteMany({
    where: { expiresAt: { lte: new Date(now) } },
  });
  return Number(removed?.count ?? 0);
};
