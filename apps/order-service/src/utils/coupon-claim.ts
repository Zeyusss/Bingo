import type { Prisma } from "@prisma/client";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { canTransact } from "./wallet-lock";
import type { PrismaClient } from "@prisma/client";

// A coupon use that a checkout in progress holds.
//
// The per-user limit used to be checked only against coupon_redemptions, which
// are written when the money arrives, so several sessions could pass the same
// check together and every one of them kept the discount. A claim is written
// when the session is created and deleted on every way a session can end.
//
// A use is held while a claim row exists for it or a redemption row exists for
// it. That is the one definition, and every reader counts with it
// (countHeldCouponUses, countHeldCouponClaims): the seed of the allowance
// document, the admission check below, and the coupon validation that the cart,
// the checkout and the pricing re-check all answer through.
//
// usedCount is left alone. It keeps counting redemptions, and a claim is
// counted against the global cap by adding the held claims to it: incrementing
// usedCount at checkout would put a number there the usage reconcile cannot
// explain, and that job would set it back down.

// What a buyer is told when it is their own allowance that refuses them, and the
// read that picks between the two sentences.
//
// The count is their redemptions plus the claims their other checkouts hold. A
// buyer who has redeemed the code has used it. A buyer whose only use is a claim
// has not: the claim is a checkout still in flight, and telling them they used a
// coupon they never used is row 828. The sentence has to be right about both ways
// that checkout can end: a cancelled or expired checkout has its claim released
// and the use comes back, while a completed one converts the claim into a
// redemption (shared.ts:765-770) and the use stays spent. Promising the use back
// on completion would let the buyer run that checkout expecting the code to
// return.
const logger = createLogger("order-service");

export const PER_USER_USED_REFUSAL = "You have already used this coupon.";
export const PER_USER_IN_PROGRESS_REFUSAL =
  "A checkout with this coupon is still in progress. If that checkout is cancelled or expires, the use comes back; if it completes, the coupon is used there.";

/** Which of the two sentences the buyer's own rows earn. */
export const perUserCouponRefusal = async ({
  prisma,
  couponId,
  userId,
  perUserLimit,
}: {
  prisma: Prisma.TransactionClient;
  couponId: string;
  userId: string;
  perUserLimit: number | null | undefined;
}): Promise<string> => {
  // No caller casts this. A null limit means the refusal came from somewhere
  // other than the per-user check, and `redeemed >= null` is true, so answering
  // anyway would tell every buyer they had already used the coupon.
  if (perUserLimit == null) {
    throw new Error(
      "perUserCouponRefusal was asked for a per-user sentence with no per-user limit",
    );
  }
  // The redemption half alone: that is the difference between a use and a claim,
  // and it is the only question the words turn on.
  //
  // The refusal has already been decided by the time this runs - the caller is
  // only choosing the words for it - so a read that fails here must not decide
  // anything, and least of all turn a refusal into a 500. On the checkout path
  // this read runs inside the claim's transaction, where a throw leaves the buyer
  // with a 500 in place of the 409 they had already earned; on the resolve path
  // it runs before any refusal reaches them at all.
  let redeemed: number;
  try {
    redeemed = Number(
      await prisma.coupon_redemptions.count({ where: { couponId, userId } }),
    );
  } catch (error) {
    console.error(
      `Coupon refusal for coupon ${couponId} and buyer ${userId} fell back to the in-progress sentence: the buyer's redemption rows could not be read:`,
      error,
    );
    // Why this sentence and not the other. The refusal says the buyer holds a
    // use, and the two sentences say it is a redemption or that it is a claim.
    // A claim is a use that is not a redemption, so this is the only one of the
    // two that can be true without the rows - and it is the one that cannot
    // accuse a buyer of something that was never verified. Row 828 exists because
    // the used sentence was said to buyers whose use was a checkout in flight;
    // saying it again whenever this read fails would re-create exactly that.
    return PER_USER_IN_PROGRESS_REFUSAL;
  }
  return redeemed >= perUserLimit
    ? PER_USER_USED_REFUSAL
    : PER_USER_IN_PROGRESS_REFUSAL;
};

// Only a floor: a checkout passes its own expiry, which is the session's maximum
// life. This is what a caller with no session clock falls back to.
export const CLAIM_TTL_MS = 20 * 60 * 1000;

// A little past the session's own cap, so the claim never expires while a
// checkout it belongs to can still be paid.
export const CLAIM_GRACE_MS = 5 * 60 * 1000;

// Which limit refuses a use, decided in one place.
//
// The comparison was written out at nine places across four files: this claim,
// the coupon validation the cart and the payment step share, the completion path
// that converts a claim into a redemption, and the undo path that asks whether a
// cancelled order's use may be counted again. They did not agree about the
// order. Two of them answered the buyer's own allowance before asking whether the
// code had a use left, so a buyer who was over both was told it was their limit,
// while the next buyer to ask the same exhausted code was told it was finished:
// the same state, two answers, decided by who asked. Neither answer let a use
// through, so nothing was oversold - what was wrong is that the sentence is a
// fact about the code and it changed with the buyer.
//
// The order is the rule: the cap first, then the buyer's own allowance. A code
// with no uses left is finished for everybody, and telling one buyer it is their
// personal limit sends them to support to argue about a code that has none left.
//
// This is a comparison, not a query. Every caller still counts with the readers
// above, because what a held use is, and whether a sweep has to run before
// refusing, are per-caller facts: a claim counts for the cap and for the buyer,
// the completion path has the counter in its own transaction, and the undo path
// is asking whether the code is full rather than refusing anyone.
export type CouponLimitRefusal = "cap" | "per-user" | "no-user" | null;

export const couponLimitRefusal = ({
  usedCount,
  heldForCode,
  maxUses,
  usedByBuyer,
  perUserLimit,
}: {
  /** Every redemption of the code. */
  usedCount?: number | null;
  /** Uses other checkouts are holding, which the code's cap counts too. */
  heldForCode?: number | null;
  maxUses?: number | null;
  /**
   * The buyer's held uses, or null when no buyer was identified - which is
   * "no-user", not zero uses. A caller that only asks about the code passes
   * perUserLimit: null, and this is never read.
   */
  usedByBuyer?: number | null;
  perUserLimit?: number | null;
}): CouponLimitRefusal => {
  if (maxUses != null && Number(usedCount ?? 0) + Number(heldForCode ?? 0) >= maxUses) {
    return "cap";
  }
  if (perUserLimit == null) return null;
  // A caller that passes the limit but not the count has forgotten to read it,
  // and the comparison a missing number would get is "no uses" - the answer that
  // allows the use. Undefined says "I did not count"; null says "there was no
  // buyer to count", which is a real answer. Only the second passes through.
  if (usedByBuyer === undefined) {
    throw new Error(
      "couponLimitRefusal was asked about a per-user limit without the buyer's held uses: pass the count, or null when no buyer was identified",
    );
  }
  if (usedByBuyer === null) return "no-user";
  return usedByBuyer >= perUserLimit ? "per-user" : null;
};

// "no-user" is not a limit being hit: the claim cannot be attributed to a
// buyer at all. It is a separate answer so the checkout can say what is true.
export type ClaimRefusal = "per-user" | "cap" | "no-user";

export type ClaimResult =
  | { ok: true; claimId: string; expiresAt: Date }
  | { ok: false; reason: ClaimRefusal };

/**
 * What a held use is, in one place.
 *
 * A buyer holds a use of a code while a claim row exists for it, or a redemption
 * row exists for it. Every reader that decides whether a use is still held asks
 * here, so the checkout, the order-cancel path, the refund path and an admin view
 * cannot answer differently from each other or from the allowance.
 *
 * Every claim row counts, live or expired. A claim that expired before the sweep
 * reached it is a row the give-back counts when it deletes it, so reading it as
 * unheld here and counting it there leaves the stored allowance one low per row.
 * All claims cannot count a use twice: completion deletes the claim as it writes
 * the redemption, in one transaction (completeOrders in shared.ts).
 *
 * ownSessions is the buyer's own checkout, not an exception to the rule: the use
 * the session in front of them is holding is the use being asked about, and
 * counting it would refuse every checkout that already holds one.
 */
const heldUseWhere = ({
  couponId,
  userId,
  ownSessions = [],
}: {
  couponId: string;
  userId?: string;
  ownSessions?: string[];
}) => {
  // Built field by field rather than with an undefined in it: Prisma drops an
  // undefined field from a where clause, and a dropped userId would widen the
  // count to every buyer's rows for the code.
  const claims: Record<string, unknown> = { couponId };
  if (userId) claims.userId = userId;
  if (ownSessions.length) claims.NOT = { sessionId: { in: ownSessions } };
  return {
    claims,
    redemptions: userId ? { couponId, userId } : { couponId },
  };
};

/** The whole definition: the claim rows a buyer holds, plus their redemptions. */
export const countHeldCouponUses = async ({
  prisma,
  couponId,
  userId,
  ownSessions,
}: {
  prisma: Prisma.TransactionClient;
  couponId: string;
  userId: string;
  ownSessions?: string[];
}): Promise<number> => {
  const where = heldUseWhere({ couponId, userId, ownSessions });
  const [redeemed, held] = await Promise.all([
    prisma.coupon_redemptions.count({ where: where.redemptions }),
    prisma.coupon_claims.count({ where: where.claims }),
  ]);
  return Number(redeemed) + Number(held);
};

/**
 * The claim half alone, for a cap whose number already counts redemptions:
 * usedCount is every redemption of the code, so adding them again would count
 * them twice.
 */
export const countHeldCouponClaims = async ({
  prisma,
  couponId,
  userId,
  ownSessions,
}: {
  prisma: Prisma.TransactionClient;
  couponId: string;
  userId?: string;
  ownSessions?: string[];
}): Promise<number> => {
  const where = heldUseWhere({ couponId, userId, ownSessions });
  return Number(await prisma.coupon_claims.count({ where: where.claims }));
};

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
  prisma: Prisma.TransactionClient;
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
 * The seed is what the buyer already holds - their redemption rows plus every
 * claim row, live or expired - so a buyer with history is not handed a fresh
 * allowance the first time they claim after this ships. It is counted with
 * countHeldCouponUses, the same function the admission check and the coupon
 * validation use, so the stored count and the answers read from it agree.
 *
 * Every claim counts, not only the live ones, because the give-back counts every
 * row it deletes. A claim that expired before this seed never counted as live,
 * and the sweep still hands a use back when it removes that row; the give-back
 * holds a claim row and no record of what the seed decided, so the seed is the
 * side that has to agree with it. Counting live claims only here and giving back
 * every row there leaves the stored count one low per expired row, and the
 * per-user limit then fails open.
 *
 * All claims cannot count a use twice: the completion path deletes the claim and
 * writes the redemption in one transaction (completeOrders in shared.ts), so no
 * claim row survives alongside its redemption row.
 *
 * This checkout's own sessions are not subtracted either: a claim this checkout
 * holds is a row the give-back would count if the checkout ended, so taking it
 * off here would put the seed and the give-back back out of step.
 */
export const ensureCouponUsageDocument = async ({
  prisma,
  couponId,
  userId,
  perUserLimit,
}: {
  prisma: PrismaClient;
  couponId: string;
  userId: string;
  perUserLimit?: number | null;
}): Promise<void> => {
  if (perUserLimit == null || !userId) return;
  const existing = await prisma.coupon_user_usage.findUnique({
    where: { couponId_userId: { couponId, userId } },
    select: { id: true },
  });
  if (existing) return;

  const held = await countHeldCouponUses({ prisma, couponId, userId });
  try {
    await prisma.coupon_user_usage.create({
      data: { couponId, userId, count: held },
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
  claimRef,
}: {
  prisma: Prisma.TransactionClient;
  couponId: string;
  userId: string;
  // What this use is being handed back for: the session whose claim is being
  // deleted, or the order whose redemption row is. Only read when the give-back
  // matches nothing, and then it is the whole point of the record.
  claimRef?: string | null;
}) => {
  // Same reason as takeUserUse: without a user id this where clause matches the
  // coupon alone and would hand back a use on every buyer's allowance for it.
  if (!userId) return;
  const given = await prisma.coupon_user_usage.updateMany({
    where: { couponId, userId, count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
  // The count used to be dropped here, so a give-back that matched nothing read
  // exactly like one that matched. It matches nothing when the counter is
  // already at zero, and that is one of two faults with one symptom: the same use
  // handed back twice, or a claim that never took a use to begin with. Nothing
  // in the counter tells them apart - the use this call was for does.
  if (Number(given?.count ?? 0) === 0) {
    logger.warning(
      `Coupon give-back matched no allowance to decrement: coupon ${couponId}, buyer ${userId}, for ${claimRef || "a use with no reference"}. The counter was already at zero, so either this use was handed back twice or its claim never took one.`,
    );
  }
};

/**
 * Row 785. Whether a refunded order's coupon use comes back.
 *
 * The use comes back when the buyer ends up with neither the goods nor the thing they
 * spent it on: the order was cancelled, or the parcel never arrived. It stays spent on
 * every other full refund, and that half is what keeps the rule from being an exploit: a
 * full refund on a delivered order is either a return this schema does not record or a
 * goodwill refund where the buyer keeps the parcel, and nothing on the row tells those
 * apart. Giving the use back on either would let a buyer redeem a one-use code, keep the
 * product, and redeem it again.
 *
 * The condition, named:
 *   - a full refund, and then
 *   - the order reads Cancelled, or the case is a `not_received` one.
 *
 * Cancelled because the cancel path gives the use back itself, and a decision that lands
 * on an order already cancelled must answer the same. `not_received` because the buyer
 * never got the parcel, so there was nothing to keep. A partial refund keeps the use in
 * every case: the buyer kept part of the order, and part of what the code paid for is
 * theirs.
 *
 * What it cannot see, said rather than papered over: an order that was delivered and then
 * returned in full. Nothing on `order_cases` or `orders` records that the goods came back,
 * so that buyer keeps a spent use until a field says so.
 */
export const couponUseComesBackOnRefund = (input: {
  outcome?: string | null;
  caseType?: string | null;
  orderStatus?: string | null;
}): boolean => {
  if (String(input.outcome ?? "") !== "full_refund") return false;
  if (String(input.orderStatus ?? "") === "Cancelled") return true;
  return String(input.caseType ?? "") === "not_received";
};

/**
 * Hands back the redemption rows an order holds, with the uses they stand for.
 *
 * The rows are deleted one at a time and the delete count is what gives a use back, so a
 * second call for the same order removes nothing and hands back nothing: a retried
 * decision cannot hand the buyer two uses. The cancel path keeps its own copy of this
 * because it also has to remember the rows it removed, so an undo can put them back; this
 * one has no undo and only needs the count.
 *
 * `usedCount` comes down with the rows and never below zero, the same floor the cancel
 * path applies: the rows an order holds and the counter it decrements disagree when a
 * legacy duplicate redemption row exists, and a counter below zero stops limiting the
 * code.
 *
 * The code text is not a gate and not an identity. This used to return early when the
 * order row carried no `couponCode`, and the rows it looks for are keyed by `orderId`:
 * the text was never what found them, and it is read only to make a log line say which
 * code a reader is looking at. An order whose text is empty while its rows are not - one
 * created before the field was written, or one whose text was cleared - kept the rows and
 * kept the buyer's use spent, on the one path that exists to give it back, and the caller
 * read the empty answer as "nothing to give back". The reasoning below about the text not
 * being an identity arrived with #1503; this gate is older than the paragraph that
 * contradicts it.
 */
export const releaseOrderRedemptions = async ({
  tx,
  orderId,
  userId,
  couponCode,
}: {
  tx: Prisma.TransactionClient;
  orderId: string;
  userId?: string | null;
  couponCode?: string | null;
}): Promise<{ couponId: string; createdAt: Date }[]> => {
  const rows = await tx.coupon_redemptions.findMany({
    where: { orderId, ...(userId ? { userId } : {}) },
    select: { id: true, couponId: true, createdAt: true },
  });
  const removed: { couponId: string; createdAt: Date }[] = [];
  for (const row of rows) {
    const gone = await tx.coupon_redemptions.deleteMany({ where: { id: row.id } });
    if (Number(gone?.count ?? 0) > 0) removed.push({ couponId: row.couponId, createdAt: row.createdAt });
  }
  if (removed.length === 0) return removed;
  // The counter comes down on the code row each removed use names, by id - never by the code
  // text. The text is not an identity: deleting a code releases it, a new row can take it, and a
  // decrement that went by text takes a use off a code this order never used while the counter it
  // should have come off stays high. order-cancel.ts:365-370 carries the same reason for the
  // cancel path; this is the release path applying it rather than inventing a second account.
  //
  // Grouped by code row because an order can hold rows for more than one code, and each one's
  // counter comes down by the uses that row stands for. The floor is unchanged: a counter below
  // zero stops limiting the code, so a decrement that does not match is floored rather than left
  // short.
  const usesByCoupon = new Map<string, number>();
  for (const row of removed) {
    usesByCoupon.set(row.couponId, (usesByCoupon.get(row.couponId) ?? 0) + 1);
  }
  for (const [couponId, uses] of usesByCoupon) {
    const givenBack = await tx.discount_codes.updateMany({
      where: { id: couponId, usedCount: { gte: uses } },
      data: { usedCount: { decrement: uses } },
    });
    if (Number(givenBack?.count ?? 0) === 0) {
      const floored = await tx.discount_codes.updateMany({
        where: { id: couponId, usedCount: { lt: uses } },
        data: { usedCount: 0 },
      });
      if (Number(floored?.count ?? 0) === 0) {
        logger.warning(
          `Order ${orderId}: ${uses} redemption row(s) for code row ${couponId}${
            couponCode ? ` (code ${couponCode})` : ""
          } were given back, but its counter matched nothing to floor, so it was already zero or the row is gone.`,
        );
      }
    }
  }
  for (const row of removed) {
    await giveBackCouponUse({
      prisma: tx,
      couponId: row.couponId,
      userId: userId as string,
      claimRef: orderId,
    });
  }
  if (!couponCode && removed.length > 0) {
    // The order row records no text, so the rows just removed are the only record of
    // which code the uses came off. Named by code row id: that is the identity the
    // counter moved on, and the text would not have found it anyway.
    const codeRows = [...new Set(removed.map((row) => row.couponId))];
    logger.info(
      `Order ${orderId}: ${removed.length} coupon use(s) went back on code row(s) ${codeRows.join(", ")} although the order row records no code text; the redemption rows are the record of which code was used.`,
    );
  }
  return removed;
};

/**
 * Takes a use back without a claim, for the two paths that write a redemption
 * row with no claim in hand: undoing a cancellation, and a payment that lands
 * after the sweep has already returned the claim's use. Either way the row is a
 * use the buyer holds, so the allowance has to show it or the same code can be
 * spent on that very order.
 *
 * Unconditional and no insert: an absent document is seeded from the rows the
 * next time the buyer claims, and the row this call follows is already one of
 * them.
 *
 * If the per-user limit is ever re-keyed so it survives a delete - on the seller
 * and the code text, so a code created again with the same text remembers its
 * buyers - this call is the one that would have to resolve that key from a
 * couponId alone, so it is where the two call sites differ.
 *
 * The undo-cancel call (orders.ts, on the redemption row it is restoring) can
 * arrive after the seller deleted the code, and then the code row is gone. Its
 * seller is still reachable through the order's shopId, and today that is the
 * same value: a code is created with the seller's own id, shops.sellerId is
 * unique, and no shop update rewrites it. So the key is recoverable, but through
 * the order rather than through the coupon, and a later change to how a shop's
 * seller is set would make that route wrong without failing anything.
 *
 * The completion call (shared.ts) is the safe one: it resolved the id and
 * incremented that same row inside the same transaction, so the row is there.
 *
 * Under a re-keyed limit, a call that finds the row gone leaves the allowance
 * alone rather than guess, and the give-back warning above then reads as expected
 * on that path instead of as a bug.
 */
export const retakeCouponUse = async ({
  prisma,
  couponId,
  userId,
}: {
  prisma: Prisma.TransactionClient;
  couponId: string;
  userId: string;
}) => {
  if (!userId) return;
  // The ceiling is the number of rows that justify a use, read rather than
  // assumed: a redemption row or a claim row is what the allowance counts (see
  // heldUseWhere), so a stored count already at that number is not one short of
  // anything and this call has nothing to add. Both callers write the redemption
  // row this follows in the same transaction, so the read sees it, and the count
  // is then at most the rows behind it however many times it is called.
  const held = await countHeldCouponUses({ prisma, couponId, userId });
  await prisma.coupon_user_usage.updateMany({
    where: { couponId, userId, count: { lt: held } },
    data: { count: { increment: 1 } },
  });
};

/**
 * Deletes the expired rows it is given and hands back exactly the uses this call
 * removed.
 *
 * The delete is what decides, not the read: the path that ends a session may get
 * there first, and a use given back twice would hand the buyer an extra one.
 */
/**
 * One expired claim: the row goes, and the use goes back with it.
 *
 * These two writes are one fact, not two. Run without a transaction, a crash
 * between them leaves the row deleted and the document still counting the use -
 * the buyer is one use short until the seed rebuilds the document, and nothing
 * reports it, because the delete is what the count was read from.
 */
const releaseOneClaim = async ({
  prisma,
  claim,
}: {
  prisma: Prisma.TransactionClient;
  claim: { sessionId: string; couponId: string; userId: string };
}): Promise<number> => {
  const gone = await prisma.coupon_claims.deleteMany({
    where: { sessionId: claim.sessionId },
  });
  if (Number(gone?.count ?? 0) === 0) return 0;
  await giveBackCouponUse({
    prisma,
    couponId: claim.couponId,
    userId: claim.userId,
    claimRef: claim.sessionId,
  });
  return 1;
};

/**
 * Deletes the expired rows it is given and hands back exactly the uses this call
 * removed.
 *
 * The delete is what decides, not the read: the path that ends a session may get
 * there first, and a use given back twice would hand the buyer an extra one.
 *
 * inTransaction says the caller is already inside one - the claim path runs on the
 * checkout's transaction, where the delete and the give-back are atomic with
 * everything else that checkout does. Every other caller gets one transaction per
 * claim, opened here. Per claim and not one for the sweep: the pair that has to be
 * atomic is this row and this use, and a backlog of expired rows must not have to
 * fit inside a single transaction's timeout to make any progress at all.
 */
const releaseExpiredClaimsIn = async ({
  prisma,
  expired,
}: {
  prisma: Prisma.TransactionClient;
  expired: Array<{ sessionId: string; couponId: string; userId: string }>;
}): Promise<number> => {
  let removed = 0;
  for (const claim of expired) {
    removed += await releaseOneClaim({ prisma, claim });
  }
  return removed;
};

/**
 * The same release on the root client: one transaction per claim, opened here.
 *
 * Per claim and not one for the sweep: the pair that has to be atomic is this row and this use,
 * and a backlog of expired rows must not have to fit inside a single transaction's timeout to make
 * any progress at all.
 *
 * Two functions rather than one with an `inTransaction` flag, because the flag is the type: the
 * branch that passes the caller's handle straight through needs a transaction client, and the
 * branch that calls `$transaction` needs a client that has the method - a transaction client
 * cannot open another. A boolean cannot tell the compiler which one it holds, and the flag was the
 * one thing a caller could get wrong without a type saying so.
 */
const releaseExpiredClaims = async ({
  prisma,
  expired,
}: {
  prisma: PrismaClient;
  expired: Array<{ sessionId: string; couponId: string; userId: string }>;
}): Promise<number> => {
  let removed = 0;
  for (const claim of expired) {
    removed += await prisma.$transaction((tx: Prisma.TransactionClient) =>
      releaseOneClaim({ prisma: tx, claim }),
    );
  }
  return removed;
};

/**
 * The same sweep, narrowed to one code, for the cart step.
 *
 * resolveCouponFromDb refuses a buyer before the claim path is ever reached, and
 * it refuses on the same rows: the buyer's held uses for the per-user limit, and
 * every buyer's rows for the code's cap. An expired row is a use nobody holds,
 * but it stays counted until something deletes it, and the only production
 * caller of the sweep is a cron job - so a stalled job refused the buyer at the
 * cart, with the "still in progress" sentence or with the code called fully
 * used, on a checkout that would have gone through. Sweeping the code here is
 * what keeps the two steps telling the buyer the same story.
 *
 * Called only when a refusal is about to be given, so the happy path stays one
 * count and the sweep costs a read plus the deletes it actually needs.
 */
export const sweepExpiredCouponClaimsForCoupon = async ({
  prisma,
  couponId,
  now = Date.now(),
}: {
  prisma: PrismaClient;
  couponId: string;
  now?: number;
}): Promise<number> => {
  const expired = await prisma.coupon_claims.findMany({
    where: { couponId, expiresAt: { lte: new Date(now) } },
    select: { sessionId: true, couponId: true, userId: true },
  });
  if (expired.length === 0) return 0;
  return releaseExpiredClaims({ prisma, expired });
};

/**
 * The sweep, narrowed to one buyer's claims for one code, for the claim path.
 *
 * The number that refuses a buyer is the stored count (takeUserUse), and it
 * counts a claim row until that row is deleted: the seed counts every row and
 * the give-back hands back exactly the rows it removes. An expired row nobody
 * swept therefore holds a use the buyer no longer has. The only production
 * caller of the sweep is a cron job, so entitlement would stop the moment that
 * job did, and a stalled job refuses a buyer a code they are entitled to.
 *
 * Leaving expired rows out of the seed instead cannot work. The seed and the
 * give-back have to agree on what a claim row is worth, and the sweep hands back
 * every row it deletes: a seed that skipped expired rows would sit below the
 * truth by one per row, and the sweep would then take the count under what the
 * buyer actually holds - the limit failing open, which is the defect the ledger
 * series was about. So the count keeps counting every row, and the claim path
 * does this work instead of waiting for the cron.
 *
 * Called on the checkout transaction when the claim is: a rollback puts the rows
 * and the uses back together, and a row the cron swept a moment earlier simply
 * matches nothing here.
 */
const expiredClaimsForBuyer = async (
  prisma: Pick<PrismaClient, "coupon_claims">,
  couponId: string,
  userId: string,
  now: number,
) => {
  // Same reason as everywhere else here: without a buyer the filter would widen
  // to the coupon and hand back uses on other buyers' allowances.
  if (!userId) return [];
  return prisma.coupon_claims.findMany({
    where: { couponId, userId, expiresAt: { lte: new Date(now) } },
    select: { sessionId: true, couponId: true, userId: true },
  });
};

export const sweepExpiredCouponClaimsForBuyer = async ({
  prisma,
  couponId,
  userId,
  now = Date.now(),
}: {
  prisma: PrismaClient;
  couponId: string;
  userId: string;
  now?: number;
}): Promise<number> => {
  const expired = await expiredClaimsForBuyer(prisma, couponId, userId, now);
  if (expired.length === 0) return 0;
  return releaseExpiredClaims({ prisma, expired });
};

/**
 * The same sweep on a transaction the caller already holds.
 *
 * Two functions rather than one with a flag, for the reason `releaseExpiredClaims` gives: the
 * checkout's handle cannot open a transaction of its own, so the branch that needs one cannot be
 * reached from it, and a boolean was the only thing keeping the two apart. On the checkout's
 * transaction the delete and the give-back are already atomic with everything else that checkout
 * does, and opening a second transaction there is not allowed.
 */
export const sweepExpiredCouponClaimsForBuyerInTransaction = async ({
  prisma,
  couponId,
  userId,
  now = Date.now(),
}: {
  prisma: Prisma.TransactionClient;
  couponId: string;
  userId: string;
  now?: number;
}): Promise<number> => {
  const expired = await expiredClaimsForBuyer(prisma, couponId, userId, now);
  if (expired.length === 0) return 0;
  return releaseExpiredClaimsIn({ prisma, expired });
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
  prisma: Prisma.TransactionClient;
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
  // The buyer's held uses, counted in the block below because the sweep that
  // runs first is what makes the number right. Null means not counted, which is
  // only the case when the code has no per-user limit to check.
  let usedByBuyer: number | null = null;
  if (perUserLimit != null) {
    // A buyer's expired claim is a use they no longer hold, and the count that
    // decides below is the stored one. Waiting for the cron sweep would let a
    // stalled job refuse them, so this checkout hands back what has expired for
    // this buyer and this code before it counts anything.
    await sweepExpiredCouponClaimsForBuyerInTransaction({ prisma, couponId, userId, now });

    // Neither this session's own claim nor the replaced one's counts against the
    // buyer: the first is the use being refreshed, the second is a checkout they
    // are still the owner of.
    //
    // This is the same count the allowance document is seeded from and the
    // coupon validation answers with. It used to count only live claims here
    // while the seed counted every row, so the two disagreed about a buyer whose
    // only use was an expired claim the sweep had not reached yet: this check
    // admitted them and the allowance refused them, and after the document
    // drifted it could be the other way round.
    usedByBuyer = await countHeldCouponUses({
      prisma,
      couponId,
      userId,
      ownSessions,
    });
  }

  // The claim half of the definition, not the redemptions: usedCount is already
  // every redemption of the code. The caller's own claims are excluded here too:
  // a buyer replacing their own checkout must not be told the code is used up
  // because of it.
  //
  // Counted after the buyer's sweep above, and that order matters: the sweep
  // hands back this buyer's expired claims, and one of them counted here would
  // read as a use somebody is holding and refuse a code that has room.
  const heldForCode =
    maxUses != null ? await countHeldCouponClaims({ prisma, couponId, ownSessions }) : null;

  // Both limits in one comparison, cap first, and before anything is written:
  // the buyer's own allowance is refused here rather than by the conditional
  // increment below, so a buyer who is over both is told the code is finished.
  const refusal = couponLimitRefusal({
    usedCount,
    heldForCode,
    maxUses,
    usedByBuyer,
    perUserLimit,
  });
  if (refusal === "cap") return { ok: false, reason: "cap" };
  if (refusal === "per-user") return { ok: false, reason: "per-user" };

  if (perUserLimit != null) {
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
            await giveBackCouponUse({
              prisma,
              couponId,
              userId,
              claimRef: replacedSessionId,
            });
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
  prisma: PrismaClient;
  sessionId: string;
}): Promise<number> => {
  // One transaction, because the row and the use are one fact. releaseOneClaim
  // says it in its own comment, and it is the whole reason this is a transaction
  // and not a nicety: "These two writes are one fact, not two. Run without a
  // transaction, a crash between them leaves the row deleted and the document
  // still counting the use - the buyer is one use short until the seed rebuilds
  // the document, and nothing reports it, because the delete is what the count was
  // read from."
  //
  // Every caller that ends a session without a sale catches the error and leaves the
  // claim to its expiry: order-lifecycle.job.ts:214, payment.ts:1016, payment.ts:1526,
  // payment.ts:1690, checkout.ts:158, checkout.ts:214 (and shared.ts:473, which logs
  // the failure without that promise). The sweep cannot honour it: it hands back the
  // rows it deletes, and this row would already be gone. So the promise those logs
  // make is only true when the delete and the give-back land together or not at all.
  //
  // Two things this branch does not have behind it. The else arm - a client that is
  // already a transaction - is exercised by no case; it rests on Prisma's type, not on
  // a test. And the release now takes a transaction that writes the same allowance
  // document the claim transaction writes, so a conflict between the two surfaces to
  // the caller whose catch logs the expiry promise: a new failure surface on paths
  // that had none, coherent with the rest of the file, but worth knowing.
  //
  // A transaction here rather than a shared helper with the sweep, on purpose.
  // releaseOneClaim is module-private and stays that way: the sweep's shape - one
  // row per call, with the caller saying whether it is already inside a
  // transaction - is not the shape this needs, and exporting it would make the
  // sweep's loop a public contract for one caller. The sweep had the same choice
  // and copied the builder's shape rather than reaching into it; this is the same
  // call in the other direction.
  const release = async (client: any): Promise<number> => {
    // Read before the delete: the use goes back to the buyer with the claim, and
    // without it a cancelled checkout would spend their allowance for good.
    const claim = await client.coupon_claims.findUnique({
      where: { sessionId },
      select: { couponId: true, userId: true },
    });
    const removed = await client.coupon_claims.deleteMany({ where: { sessionId } });
    if (Number(removed?.count ?? 0) > 0 && claim) {
      await giveBackCouponUse({
        prisma: client,
        couponId: claim.couponId,
        userId: claim.userId,
        claimRef: sessionId,
      });
    }
    return Number(removed?.count ?? 0);
  };
  // A client that is already a transaction has no $transaction of its own. Every
  // caller today passes the root client, so this is the branch that keeps that fact
  // from becoming a requirement of the signature. canTransact is the file's one
  // definition of that question (wallet-lock.ts:83), and its docstring says the only
  // clients that cannot transact are test doubles - which is a better reason for this
  // branch than a second copy of the typeof check would be.
  return canTransact(prisma) ? prisma.$transaction(release) : release(prisma);
};

// A session whose Redis key expired without any of the paths above running
// leaves a claim behind. Its own expiry is what clears it.
export const sweepExpiredCouponClaims = async ({
  prisma,
  now = Date.now(),
}: {
  prisma: PrismaClient;
  now?: number;
}): Promise<number> => {
  const expired = await prisma.coupon_claims.findMany({
    where: { expiresAt: { lte: new Date(now) } },
    select: { sessionId: true, couponId: true, userId: true },
  });
  return releaseExpiredClaims({ prisma, expired });
};
