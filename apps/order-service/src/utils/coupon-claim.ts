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

// "no-user" is not a limit being hit: the claim cannot be attributed to a
// buyer at all. It is a separate answer so the checkout can say what is true.
export type ClaimRefusal = "per-user" | "cap" | "no-user";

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
 * One conditional update on one document. Mongo applies it to a single document
 * at a time, so of two checkouts that ask together exactly one gets the last
 * use, whatever else they have in common - which the version that leaned on a
 * stock conflict could not say.
 *
 * There is no insert here on purpose. The document is created before the
 * checkout transaction opens (ensureCouponUsageDocument), because an insert is
 * the one write that can collide and a duplicate key inside a MongoDB
 * transaction aborts the whole transaction: a clean refusal used to leave as a
 * 500 that way. With the document guaranteed, this update is the whole guarantee.
 */
const takeUserUse = async ({
  prisma,
  couponId,
  userId,
  perUserLimit,
}: {
  prisma: any;
  couponId: string;
  userId: string;
  perUserLimit: number;
}): Promise<boolean> => {
  // Prisma drops an undefined field from a where clause, so this update would
  // not filter on nothing - it would filter on the coupon alone and move every
  // buyer's allowance for that code. Refuse instead.
  if (!userId) return false;
  const taken = await prisma.coupon_user_usage.updateMany({
    where: { couponId, userId, count: { lt: perUserLimit } },
    data: { count: { increment: 1 } },
  });
  return Number(taken?.count ?? 0) === 1;
};

/**
 * Creates the buyer's allowance document for this code if it is not there yet.
 *
 * Called before the checkout transaction opens. The insert is the one write that
 * can collide, and out here a duplicate key is an ordinary error to ignore
 * rather than an aborted transaction: the loser of a race finds the winner's
 * document and its next conditional update decides. In here it is idempotent.
 *
 * The seed is what the buyer already holds - their redemption rows plus the
 * claims still live, minus this checkout's own sessions - so a buyer with
 * history is not handed a fresh allowance the first time they claim after this
 * ships.
 */
export const ensureCouponUsageDocument = async ({
  prisma,
  couponId,
  userId,
  perUserLimit,
  ownSessions = [],
  now = Date.now(),
}: {
  prisma: any;
  couponId: string;
  userId: string;
  perUserLimit?: number | null;
  ownSessions?: string[];
  now?: number;
}): Promise<void> => {
  if (perUserLimit == null || !userId) return;
  const existing = await prisma.coupon_user_usage.findUnique({
    where: { couponId_userId: { couponId, userId } },
    select: { id: true },
  });
  if (existing) return;

  const [redeemed, held] = await Promise.all([
    prisma.coupon_redemptions.count({ where: { couponId, userId } }),
    prisma.coupon_claims.count({
      where: {
        couponId,
        userId,
        ...liveBefore(now),
        ...(ownSessions.length ? { NOT: { sessionId: { in: ownSessions } } } : {}),
      },
    }),
  ]);
  try {
    await prisma.coupon_user_usage.create({
      data: { couponId, userId, count: Number(redeemed) + Number(held) },
    });
  } catch (error) {
    // The other checkout created it between the read and this insert. Its count
    // is the same answer, and the conditional update decides from here.
    if (!isDuplicateKey(error)) throw error;
  }
};

/**
 * Hands one use back, with the claim it was held for.
 *
 * A buyer with no allowance document is left alone: the next claim seeds the
 * document from their redemption rows, so an absent document is already the
 * truth and creating one here would only add a write that can fail.
 */
export const giveBackCouponUse = async ({
  prisma,
  couponId,
  userId,
}: {
  prisma: any;
  couponId: string;
  userId: string;
}) => {
  // Same reason as takeUserUse: without a user id this where clause matches the
  // coupon alone and would hand back a use on every buyer's allowance for it.
  if (!userId) return;
  await prisma.coupon_user_usage.updateMany({
    where: { couponId, userId, count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
};

/**
 * Takes a use back without a claim, for the one path that puts a redemption row
 * back: undoing a cancellation. The restored row is a use the buyer holds, so
 * the allowance has to show it or the same code can be spent on that very order.
 *
 * Unconditional and no insert: an absent document is seeded from the rows the
 * next time the buyer claims, and the row this call follows is already one of
 * them.
 */
export const retakeCouponUse = async ({
  prisma,
  couponId,
  userId,
}: {
  prisma: any;
  couponId: string;
  userId: string;
}) => {
  if (!userId) return;
  await prisma.coupon_user_usage.updateMany({
    where: { couponId, userId },
    data: { count: { increment: 1 } },
  });
};

/**
 * Gives the coupon's own counter back the uses a cancellation removed.
 *
 * The counter is `discount_codes.usedCount`, and it is what a cap check compares
 * against `maxUses`. Two ways a plain `decrement` gets it wrong: it can pass zero
 * and leave a negative counter, which reads as "uses available" to every cap
 * check, and its `gt: 0` guard silently skips the whole give-back when the counter
 * had already reached zero, which leaves the counter higher than the redemption
 * rows say and refuses a buyer who is entitled - with nothing to show it happened.
 *
 * So the read does the arithmetic and the write carries the floor: `giveBack` is
 * what is actually there, `gte: giveBack` refuses any write that would pass zero,
 * and a shortfall is logged with both numbers, because a skipped give-back that
 * nobody can see is the failure this replaces.
 *
 * `coupon-usage-reconcile.ts` recomputes the counter from the redemption rows, so
 * a shortfall here is a window rather than permanent drift - the log is what tells
 * a person the window was hit.
 */
export const giveBackCouponUses = async ({
  prisma,
  couponCode,
  removedCount,
  logger,
  orderId,
}: {
  prisma: any;
  couponCode: string;
  removedCount: number;
  logger: any;
  orderId: string;
}) => {
  if (removedCount <= 0) return;
  const row = await prisma.discount_codes.findUnique({
    where: { discountCode: couponCode },
    select: { usedCount: true },
  });
  const held = Math.max(0, Math.round(Number(row?.usedCount ?? 0)));
  const giveBack = Math.min(held, removedCount);
  if (giveBack > 0) {
    const written = await prisma.discount_codes.updateMany({
      where: { discountCode: couponCode, usedCount: { gte: giveBack } },
      data: { usedCount: { decrement: giveBack } },
    });
    // The floor is read above and spent here, and the two are not one statement:
    // between them the counter can fall below what this give-back would subtract,
    // and the guard then matches nothing. A count of zero is a give-back that did
    // not happen, which leaves the counter exactly as high as the shortfall line
    // below describes - the same drift reached the other way - so it is said
    // rather than assumed away.
    if (Number(written?.count ?? 0) === 0) {
      logger.warning(
        `Order ${orderId}: the code ${couponCode} was to give back ${giveBack} use(s) but its counter fell below that between the read and the write, so nothing was given back. The counter is now ${removedCount} higher than the redemption rows show, so a buyer may be refused a use they hold; coupon-usage-reconcile recomputes it from the rows.`,
      );
    }
  }
  if (giveBack < removedCount) {
    logger.warning(
      `Order ${orderId}: the code ${couponCode} gave back ${giveBack} of the ${removedCount} use(s) this cancellation removed, because its counter read ${held}. The counter is now ${removedCount - giveBack} higher than the redemption rows show, so a buyer may be refused a use they hold; coupon-usage-reconcile recomputes it from the rows.`,
    );
  }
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
  // read as a second use. The old claim is deleted in this same transaction, so
  // the use moves rather than being handed back twice: closeReplacedSession
  // releases that session once this commits, and a give-back there on top of the
  // one here would hand the buyer an extra use.
  replacedSessionId?: string | null;
  perUserLimit?: number | null;
  maxUses?: number | null;
  usedCount?: number | null;
  // How long the use is held: the session's own maximum life, not a fixed
  // window, so a checkout that may still be paid cannot lose its claim first.
  expiresAt?: Date;
  now?: number;
}): Promise<ClaimResult> => {
  // A claim belongs to one buyer: the row it writes carries userId, and every
  // filter below narrows on it. Without one, Prisma drops the field and the
  // filters widen to the whole coupon, so there is nothing safe to do here.
  if (!userId) return { ok: false, reason: "no-user" };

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
        // one. The old claim is deleted here and the use is given back only when
        // this call is the one that removed it: closeReplacedSession releases the
        // same session after this commits, and a second give-back there would
        // hand the buyer an extra use. A rollback puts the old claim back with
        // everything else, so deleting it here cannot strand the old session.
        const replaced = await prisma.coupon_claims.findUnique({
          where: { sessionId: replacedSessionId },
          select: { couponId: true, userId: true },
        });
        if (replaced?.couponId === couponId && replaced?.userId === userId) {
          const gone = await prisma.coupon_claims.deleteMany({
            where: { sessionId: replacedSessionId },
          });
          if (Number(gone?.count ?? 0) > 0) {
            await giveBackCouponUse({ prisma, couponId, userId });
          }
        }
      }
      const taken = await takeUserUse({
        prisma,
        couponId,
        userId,
        perUserLimit,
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
    await giveBackCouponUse({ prisma, couponId: claim.couponId, userId: claim.userId });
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
    await giveBackCouponUse({
      prisma,
      couponId: claim.couponId,
      userId: claim.userId,
    });
  }
  return removed;
};
