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

// Only a floor: a checkout passes its own expiry, which is the session's maximum
// life. This is what a caller with no session clock falls back to.
export const CLAIM_TTL_MS = 20 * 60 * 1000;

// A little past the session's own cap, so the claim never expires while a
// checkout it belongs to can still be paid.
export const CLAIM_GRACE_MS = 5 * 60 * 1000;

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
  replacedSessionId,
  perUserLimit,
  maxUses,
  usedCount,
  expiresAt: expiresAtInput,
  now = Date.now(),
}: {
  prisma: any;
  couponId: string;
  userId: string;
  sessionId: string;
  // The checkout this one is replacing. Its claim is the buyer's own, so it is
  // not counted against them: changing the cart and checking out again must not
  // read as a second use. The old claim is left in place rather than deleted
  // here, because this runs inside the order transaction and a rollback has to
  // leave the old session's hold exactly where it was.
  replacedSessionId?: string | null;
  perUserLimit?: number | null;
  maxUses?: number | null;
  usedCount?: number | null;
  // How long the use is held: the session's own maximum life, not a fixed
  // window, so a checkout that may still be paid cannot lose its claim first.
  expiresAt?: Date;
  now?: number;
}): Promise<ClaimResult> => {
  const expiresAt = expiresAtInput ?? new Date(now + CLAIM_TTL_MS);
  const ownSessions = [sessionId, replacedSessionId].filter(
    (id): id is string => Boolean(id),
  );
  // Neither this session's own claim nor the replaced one's counts against the
  // buyer: the first is the use being refreshed, the second is a checkout they
  // are still the owner of.
  const notOwnSessions = { sessionId: { in: ownSessions } };

  if (perUserLimit != null) {
    const [redeemed, held] = await Promise.all([
      prisma.coupon_redemptions.count({ where: { couponId, userId } }),
      prisma.coupon_claims.count({
        where: { couponId, userId, ...liveBefore(now), NOT: notOwnSessions },
      }),
    ]);
    if (Number(redeemed) + Number(held) >= perUserLimit) {
      return { ok: false, reason: "per-user" };
    }
  }

  if (maxUses != null) {
    // The caller's own claims are excluded here too: a buyer replacing their
    // own checkout must not be told the code is used up because of it.
    const held = await prisma.coupon_claims.count({
      where: { couponId, ...liveBefore(now), NOT: notOwnSessions },
    });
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
