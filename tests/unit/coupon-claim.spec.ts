// A coupon use held by a checkout in progress. The point of the claim is that
// the per-user limit is checked against uses that are in flight, not only
// against redemptions, which are written when the money arrives.
import {
  CLAIM_TTL_MS,
  claimCouponForCheckout,
  convertCouponClaim,
  releaseCouponClaim,
  sweepExpiredCouponClaims,
} from "../../apps/order-service/src/utils/coupon-claim";

const makePrisma = (
  { redemptions = [], claims = [], usedCount = 0 }: {
    redemptions?: Array<{ couponId: string; userId: string }>;
    claims?: Array<{ id: string; couponId: string; userId: string; sessionId: string; expiresAt: Date }>;
    usedCount?: number;
  } = {},
) => {
  const store = {
    redemptions: [...redemptions],
    claims: [...claims],
    usages: [] as Array<{ couponId: string; userId: string; count: number }>,
  };
  let next = store.claims.length + 1;
  const matches = (row: any, where: any) => {
    if (where.couponId && row.couponId !== where.couponId) return false;
    if (where.userId && row.userId !== where.userId) return false;
    if (where.sessionId && row.sessionId !== where.sessionId) return false;
    const notOwn = where.NOT?.sessionId;
    if (notOwn) {
      const excluded: string[] = Array.isArray(notOwn.in) ? notOwn.in : [notOwn];
      if (excluded.includes(row.sessionId)) return false;
    }
    if (where.expiresAt?.gt && !(row.expiresAt > where.expiresAt.gt)) return false;
    if (where.expiresAt?.lte && !(row.expiresAt <= where.expiresAt.lte)) return false;
    return true;
  };
  const prisma = {
    coupon_redemptions: {
      count: jest.fn(async ({ where }: any) =>
        store.redemptions.filter((row) => matches(row, where)).length),
    },
    coupon_claims: {
      count: jest.fn(async ({ where }: any) => store.claims.filter((row) => matches(row, where)).length),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = store.claims.find((row) => row.sessionId === where.sessionId);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: `claim-${next++}`, ...create };
        store.claims.push(row);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const keep = store.claims.filter((row) => !matches(row, where));
        const removed = store.claims.length - keep.length;
        store.claims.length = 0;
        store.claims.push(...keep);
        return { count: removed };
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        store.claims.find((row) => row.sessionId === where.sessionId) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        store.claims.filter((row) => matches(row, where))),
    },
    // The allowance document: one row per coupon and buyer, moved by conditional
    // updates the way Mongo applies them, and created at most once.
    coupon_user_usage: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = store.usages.find(
          (usage) => usage.couponId === where.couponId && usage.userId === where.userId,
        );
        if (!row) return { count: 0 };
        if (where.count?.lt != null && !(row.count < where.count.lt)) return { count: 0 };
        if (where.count?.gt != null && !(row.count > where.count.gt)) return { count: 0 };
        if (data.count?.increment) row.count += data.count.increment;
        if (data.count?.decrement) row.count -= data.count.decrement;
        return { count: 1 };
      }),
      create: jest.fn(async ({ data }: any) => {
        const taken = store.usages.some(
          (usage) => usage.couponId === data.couponId && usage.userId === data.userId,
        );
        if (taken) {
          const error: any = new Error("Unique constraint failed");
          error.code = "P2002";
          throw error;
        }
        store.usages.push({ couponId: data.couponId, userId: data.userId, count: data.count });
        return data;
      }),
    },
    discount_codes: { usedCount },
  };
  return { prisma, store };
};

const base = { couponId: "c1", userId: "u1", sessionId: "s1" };

describe("claimCouponForCheckout", () => {
  it("takes a claim when nothing is in flight", async () => {
    const { prisma, store } = makePrisma();

    const result = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1, maxUses: 10 });

    expect(result.ok).toBe(true);
    expect(store.claims).toHaveLength(1);
    expect(store.claims[0].sessionId).toBe("s1");
  });

  it("refuses a second checkout for a buyer who already holds the last use", async () => {
    // Two tabs, same code, per-user limit 1: the first claim is in flight and
    // the second checkout is refused before any money moves.
    const { prisma, store } = makePrisma();

    const first = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });
    const second = await claimCouponForCheckout({
      ...base,
      sessionId: "s2",
      prisma,
      perUserLimit: 1,
    });

    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: "per-user" });
    expect(store.claims).toHaveLength(1);
  });

  it("counts a redemption that is already on the books", async () => {
    const { prisma } = makePrisma({ redemptions: [{ couponId: "c1", userId: "u1" }] });

    const result = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    expect(result).toEqual({ ok: false, reason: "per-user" });
  });

  it("lets another buyer hold a use when the limit is per user", async () => {
    const { prisma } = makePrisma();

    await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });
    const other = await claimCouponForCheckout({
      ...base,
      userId: "u2",
      sessionId: "s2",
      prisma,
      perUserLimit: 1,
    });

    expect(other.ok).toBe(true);
  });

  it("does not let an expired claim hold the last use", async () => {
    const stale = new Date(Date.now() - CLAIM_TTL_MS - 1000);
    const { prisma } = makePrisma({
      claims: [{ id: "claim-old", couponId: "c1", userId: "u1", sessionId: "s0", expiresAt: stale }],
    });

    const result = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    expect(result.ok).toBe(true);
  });

  it("does not count the replaced checkout against the buyer who is replacing it", async () => {
    // The buyer changes their cart and checks out again with the same code. Their
    // own earlier session holds a use, and it must not read as a second one: the
    // 409 used to come back before the old claim was released, so every retry
    // failed until the claim expired.
    const { prisma } = makePrisma();
    await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    const replacing = await claimCouponForCheckout({
      couponId: "c1",
      userId: "u1",
      sessionId: "s2",
      replacedSessionId: "s1",
      prisma,
      perUserLimit: 1,
      maxUses: 3,
      usedCount: 2,
    });

    expect(replacing.ok).toBe(true);
  });

  it("still refuses a buyer whose own claim is not the one being replaced", async () => {
    const { prisma } = makePrisma();
    await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    const third = await claimCouponForCheckout({
      couponId: "c1",
      userId: "u1",
      sessionId: "s3",
      replacedSessionId: "s2",
      prisma,
      perUserLimit: 1,
    });

    expect(third).toEqual({ ok: false, reason: "per-user" });
  });

  it("takes the expiry it is given, so a long checkout keeps its claim", async () => {
    const { prisma, store } = makePrisma();
    const expiresAt = new Date(Date.now() + 90 * 60 * 1000);

    await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1, expiresAt });

    expect(store.claims[0].expiresAt).toBe(expiresAt);
  });

  it("refuses when the code's global cap is held by claims", async () => {
    const { prisma } = makePrisma({ usedCount: 2 });

    const result = await claimCouponForCheckout({
      ...base,
      prisma,
      maxUses: 3,
    });
    expect(result.ok).toBe(true);

    const next = await claimCouponForCheckout({
      ...base,
      userId: "u2",
      sessionId: "s2",
      prisma,
      maxUses: 3,
      usedCount: 2,
    });
    expect(next).toEqual({ ok: false, reason: "cap" });
  });

  it("refreshes the claim when the same session asks again", async () => {
    const { prisma, store } = makePrisma();

    await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });
    const again = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    expect(again.ok).toBe(true);
    expect(store.claims).toHaveLength(1);
  });
});

describe("release paths", () => {
  it("gives the use back when a session is replaced or cancelled", async () => {
    const { prisma, store } = makePrisma();
    await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    const released = await releaseCouponClaim({ prisma, sessionId: "s1" });
    const afterRelease = await claimCouponForCheckout({
      ...base,
      sessionId: "s2",
      prisma,
      perUserLimit: 1,
    });

    expect(released).toBe(1);
    expect(store.claims).toHaveLength(1);
    expect(afterRelease.ok).toBe(true);
  });

  it("is not an error to release a session that holds nothing", async () => {
    const { prisma } = makePrisma();

    await expect(releaseCouponClaim({ prisma, sessionId: "never" })).resolves.toBe(0);
  });

  it("converts the claim into the redemption on payment", async () => {
    const { prisma, store } = makePrisma();
    await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    await convertCouponClaim({ prisma, sessionId: "s1" });

    expect(store.claims).toHaveLength(0);
  });

  it("sweeps the claims whose session ended without telling anyone", async () => {
    const stale = new Date(Date.now() - 1000);
    const fresh = new Date(Date.now() + CLAIM_TTL_MS);
    const { prisma, store } = makePrisma({
      claims: [
        { id: "old", couponId: "c1", userId: "u1", sessionId: "s-old", expiresAt: stale },
        { id: "new", couponId: "c1", userId: "u2", sessionId: "s-new", expiresAt: fresh },
      ],
    });

    const removed = await sweepExpiredCouponClaims({ prisma });

    expect(removed).toBe(1);
    expect(store.claims.map((claim) => claim.id)).toEqual(["new"]);
  });
});

describe("the buyer's allowance", () => {
  it("creates it on a buyer's first use, so a brand-new buyer can still claim", async () => {
    const { prisma, store } = makePrisma();

    const claim = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });

    expect(claim.ok).toBe(true);
    expect(store.usages).toEqual([{ couponId: "c1", userId: "u1", count: 1 }]);
  });

  it("lets only one of two checkouts that start together take the last use", async () => {
    const { prisma, store } = makePrisma();
    const realCreate = prisma.coupon_user_usage.create;
    let reachedInsert = () => {};
    const atInsert = new Promise<void>((resolve) => {
      reachedInsert = resolve;
    });
    let releaseFirst = () => {};
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let first = true;
    prisma.coupon_user_usage.create = jest.fn(async (args: any) => {
      if (first) {
        first = false;
        // The first checkout parks here, between its count and its insert,
        // which is exactly the window the row was reproduced in.
        reachedInsert();
        await held;
      }
      return realCreate(args);
    });

    const firstClaim = claimCouponForCheckout({ ...base, sessionId: "s1", prisma, perUserLimit: 1 });
    await atInsert;
    const secondClaim = await claimCouponForCheckout({
      ...base,
      sessionId: "s2",
      prisma,
      perUserLimit: 1,
    });
    releaseFirst();
    const firstResult = await firstClaim;

    const accepted = [firstResult, secondClaim].filter((claim) => claim.ok);
    const refused = [firstResult, secondClaim].filter((claim) => !claim.ok);
    expect(accepted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ reason: "per-user" });
    expect(store.usages[0].count).toBe(1);
    expect(store.claims).toHaveLength(1);
  });

  it("seeds the allowance from what a buyer used before it existed", async () => {
    const { prisma, store } = makePrisma({ redemptions: [{ couponId: "c1", userId: "u1" }] });

    const claim = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 2 });
    const second = await claimCouponForCheckout({
      ...base,
      sessionId: "s2",
      prisma,
      perUserLimit: 2,
    });

    expect(claim.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(store.usages[0].count).toBe(2);
  });

  it("keeps the use when the money arrives, and gives it back when the session ends", async () => {
    const paid = makePrisma();
    await claimCouponForCheckout({ ...base, prisma: paid.prisma, perUserLimit: 1 });
    await convertCouponClaim({ prisma: paid.prisma, sessionId: "s1" });

    // Paid: the use is spent, so a second checkout is still refused.
    expect(paid.store.usages[0].count).toBe(1);
    const afterPayment = await claimCouponForCheckout({
      ...base,
      sessionId: "s2",
      prisma: paid.prisma,
      perUserLimit: 1,
    });
    expect(afterPayment.ok).toBe(false);

    // Cancelled: the use comes back with the claim, so the buyer can try again.
    const cancelled = makePrisma();
    await claimCouponForCheckout({ ...base, prisma: cancelled.prisma, perUserLimit: 1 });
    await releaseCouponClaim({ prisma: cancelled.prisma, sessionId: "s1" });

    const afterRelease = await claimCouponForCheckout({
      ...base,
      sessionId: "s2",
      prisma: cancelled.prisma,
      perUserLimit: 1,
    });
    expect(afterRelease.ok).toBe(true);
    expect(cancelled.store.usages[0].count).toBe(1);
  });

  it("gives the use back when a stale claim is swept", async () => {
    const stale = new Date(Date.now() - 1000);
    const { prisma, store } = makePrisma({
      claims: [{ id: "old", couponId: "c1", userId: "u1", sessionId: "s-old", expiresAt: stale }],
    });
    store.usages.push({ couponId: "c1", userId: "u1", count: 1 });

    await sweepExpiredCouponClaims({ prisma });

    expect(store.usages[0].count).toBe(0);
    const claim = await claimCouponForCheckout({ ...base, prisma, perUserLimit: 1 });
    expect(claim.ok).toBe(true);
  });
});
