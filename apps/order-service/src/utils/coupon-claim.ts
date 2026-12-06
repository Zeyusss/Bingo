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

// Prisma reports the unique key as P2002; the raw Mongo error is 11000.
const isDuplicateKey = (error: any) =>
  error?.code === "P2002" || error?.code === 11000;

/**
 * Takes one use out of the buyer's allowance for this code, or refuses.
 *
 * The count-then-insert this replaces could not refuse anything: two checkouts
 * that start together each count the uses in flight, neither sees the other's
 * uncommitted claim, and both keep the discount. A single document per buyer
 * and code is what makes the answer atomic - the increment is conditional on
 * the room being there, and Mongo applies it to one document at a time.
 */
const takeUserUse = async ({
  prisma,
  couponId,
  userId,
  perUserLimit,
  seed,
}: {
  prisma: any;
  couponId: string;
  userId: string;
  perUserLimit: number;
  // What the buyer's history says they have used, counting the use being taken
  // now. Only used when their first claim has to create the document.
  seed: number;
}): Promise<boolean> => {
  const room = { couponId, userId, count: { lt: perUserLimit } };
  const taken = await prisma.coupon_user_usage.updateMany({
    where: room,
    data: { count: { increment: 1 } },
  });
  if (Number(taken?.count ?? 0) === 1) return true;

  // No document yet, which is every buyer's first use of a code. The unique
  // key is what decides between two requests that both found nothing.
  if (seed > perUserLimit) return false;
  try {
    await prisma.coupon_user_usage.create({
      data: { couponId, userId, count: seed },
    });
    return true;
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    // The other request created the document between the update and this
    // insert. Only the conditional increment can decide now.
    const retaken = await prisma.coupon_user_usage.updateMany({
      where: room,
      data: { count: { increment: 1 } },
    });
    return Number(retaken?.count ?? 0) === 1;
  }
};

/** Hands one use back, with the claim it was held for. */
const giveBackUserUse = async ({
  prisma,
  couponId,
  userId,
}: {
  prisma: any;
  couponId: string;
  userId: string;
}) => {
  await prisma.coupon_user_usage.updateMany({
    where: { couponId, userId, count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
};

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
    const used = Number(redeemed) + Number(held);
    if (used >= perUserLimit) {
      return { ok: false, reason: "per-user" };
    }

    // The counts above answer quickly and cannot see a checkout that is
    // committing at this moment, so they are not the guarantee. The allowance
    // document is: the use is taken from it with a conditional increment, and
    // a buyer who asks twice at once gets one use.
    const alreadyHeld = await prisma.coupon_claims.findUnique({
      where: { sessionId },
      select: { id: true },
    });
    if (!alreadyHeld) {
      if (replacedSessionId) {
        // Replacing the buyer's own checkout moves their use, it does not add
        // one: give the old session's use back before taking this one. It is
        // the same transaction, so a refusal below puts it back.
        const replaced = await prisma.coupon_claims.findUnique({
          where: { sessionId: replacedSessionId },
          select: { couponId: true, userId: true },
        });
        if (replaced?.couponId === couponId && replaced?.userId === userId) {
          await giveBackUserUse({ prisma, couponId, userId });
        }
      }
      const taken = await takeUserUse({
        prisma,
        couponId,
        userId,
        perUserLimit,
        seed: used + 1,
      });
      if (!taken) return { ok: false, reason: "per-user" };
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
  // Read before the delete: the use goes back to the buyer with the claim, and
  // without it a cancelled checkout would spend their allowance for good.
  const claim = await prisma.coupon_claims.findUnique({
    where: { sessionId },
    select: { couponId: true, userId: true },
  });
  const removed = await prisma.coupon_claims.deleteMany({ where: { sessionId } });
  if (Number(removed?.count ?? 0) > 0 && claim) {
    await giveBackUserUse({ prisma, couponId: claim.couponId, userId: claim.userId });
  }
  return Number(removed?.count ?? 0);
};

// The money arrived: the claim becomes the redemption the caller writes in the
// same transaction, so there is no moment when both exist. The use is spent,
// not given back, so the allowance is left where it is.
export const convertCouponClaim = async ({
  prisma,
  sessionId,
}: {
  prisma: any;
  sessionId: string;
}): Promise<number> => {
  const removed = await prisma.coupon_claims.deleteMany({ where: { sessionId } });
  return Number(removed?.count ?? 0);
};

// A session whose Redis key expired without any of the paths above running
// leaves a claim behind. Its own expiry is what clears it.
export const sweepExpiredCouponClaims = async ({
  prisma,
  now = Date.now(),
}: {
  prisma: any;
  now?: number;
}): Promise<number> => {
  const expired = await prisma.coupon_claims.findMany({
    where: { expiresAt: { lte: new Date(now) } },
    select: { sessionId: true, couponId: true, userId: true },
  });
  let removed = 0;
  for (const claim of expired) {
    // Delete first and give back only the row this call actually removed: the
    // path that ends the session may have got there first, and a use given
    // back twice would hand the buyer an extra one.
    const gone = await prisma.coupon_claims.deleteMany({
      where: { sessionId: claim.sessionId },
    });
    if (Number(gone?.count ?? 0) === 0) continue;
    removed += 1;
    await giveBackUserUse({
      prisma,
      couponId: claim.couponId,
      userId: claim.userId,
    });
  }
  return removed;
};
