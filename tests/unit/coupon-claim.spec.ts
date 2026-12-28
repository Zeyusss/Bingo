// A coupon use held by a checkout in progress. The point of the claim is that
// the per-user limit is checked against uses that are in flight, not only
// against redemptions, which are written when the money arrives.
import { asTransactionClient, asTransactionHandle, asPrismaClient } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__couponLogger = logger;
  return { createLogger: () => logger };
});

// Imported for its side effect: it is what runs the factory above, so the logger
// the module under test writes to exists whether or not the module writes to it.
import "@packages/libs/logs/structured-logger";

import {
  CLAIM_TTL_MS,
  claimCouponForCheckout,
  ensureCouponUsageDocument,
  giveBackCouponUse,
  releaseCouponClaim,
  retakeCouponUse,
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
      findUnique: jest.fn(async ({ where }: any) => {
        const key = where?.couponId_userId ?? where ?? {};
        return (
          store.usages.find(
            (usage) => usage.couponId === key.couponId && usage.userId === key.userId,
          ) ?? null
        );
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
  // Prisma hands the callback a transaction client and runs everything in it
  // against the same store. The sweeps pass whichever client they are given.
  (prisma as any).$transaction = async (fn: any) => fn(asTransactionHandle(prisma));
  return { prisma, store };
};

// The store's matcher below reads a where clause one field at a time: `couponId`, `userId`,
// `sessionId`, a `NOT` over `sessionId`, and the two `expiresAt` comparisons. It has no reading for
// `AND` or `OR` at all, so a where carrying one is a clause it would ignore - the store would answer
// as if the clause were not there, and a case asserting a refusal or a delete would be green on a
// wider query than production asks. That is silent, which is why it is pinned rather than assumed.
const hasAndOr = (where: any): boolean => {
  if (!where || typeof where !== "object") return false;
  return Object.entries(where).some(
    ([key, value]) =>
      key === "AND" ||
      key === "OR" ||
      (Array.isArray(value) ? value.some(hasAndOr) : hasAndOr(value)),
  );
};

/** Every where clause the fixture was handed, read off the mocks rather than off the module. */
const askedWheres = (prisma: any): any[] => {
  const out: any[] = [];
  for (const delegate of Object.values(prisma)) {
    if (!delegate || typeof delegate !== "object") continue;
    for (const fn of Object.values(delegate as Record<string, any>)) {
      for (const [args] of (fn as any)?.mock?.calls ?? []) {
        if (args && typeof args === "object" && args.where && typeof args.where === "object") out.push(args.where);
      }
    }
  }
  return out;
};

const base = { couponId: "c1", userId: "u1", sessionId: "s1" };

// payment.ts creates the allowance document before it opens the checkout
// transaction, then claims inside it. Every claim in these tests takes the same
// two steps, so a test cannot pass on a path the service never takes.
const claimWith = async (args: any) => {
  if (args.perUserLimit != null) {
    await ensureCouponUsageDocument({
      prisma: args.prisma,
      couponId: args.couponId ?? base.couponId,
      userId: args.userId ?? base.userId,
      perUserLimit: args.perUserLimit,
    });
  }
  return claimCouponForCheckout(args);
};

describe("the questions the module asks the store", () => {
  it("are all flat, because the store's matcher reads no AND and no OR", async () => {
    // A claim and its allowance seed are the two paths every checkout takes, so their wheres are the
    // ones the fixture has to understand. If this reds, the module started composing a clause the
    // matcher ignores: widen the matcher in the same cut, deliberately, rather than letting the case
    // it silently weakened stay green.
    const { prisma } = makePrisma();

    await claimWith({ ...base, prisma, perUserLimit: 1, maxUses: 10 });

    const asked = askedWheres(prisma);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter(hasAndOr)).toEqual([]);
  });
});

describe("claimCouponForCheckout", () => {
  it("takes a claim when nothing is in flight", async () => {
    const { prisma, store } = makePrisma();

    const result = await claimWith({ ...base, prisma, perUserLimit: 1, maxUses: 10 });

    expect(result.ok).toBe(true);
    expect(store.claims).toHaveLength(1);
    expect(store.claims[0].sessionId).toBe("s1");
  });

  it("refuses a second checkout for a buyer who already holds the last use", async () => {
    // Two tabs, same code, per-user limit 1: the first claim is in flight and
    // the second checkout is refused before any money moves.
    const { prisma, store } = makePrisma();

    const first = await claimWith({ ...base, prisma, perUserLimit: 1 });
    const second = await claimWith({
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

    const result = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(result).toEqual({ ok: false, reason: "per-user" });
  });

  it("lets another buyer hold a use when the limit is per user", async () => {
    const { prisma } = makePrisma();

    await claimWith({ ...base, prisma, perUserLimit: 1 });
    const other = await claimWith({
      ...base,
      userId: "u2",
      sessionId: "s2",
      prisma,
      perUserLimit: 1,
    });

    expect(other.ok).toBe(true);
  });

  it("hands an expired claim's use back on the next claim, not on the sweep", async () => {
    // The count is every claim row plus redemptions, so an expired row holds its
    // use until something deletes the row - and the only production caller of
    // the sweep is a cron job. A stalled job therefore refused a buyer who held
    // nothing, which is row 749. The claim path hands back the buyer's own
    // expired rows before it counts. This test used to assert the refusal: it
    // pinned waiting for the cron as the rule, which is the defect.
    const stale = new Date(Date.now() - CLAIM_TTL_MS - 1000);
    const { prisma, store } = makePrisma({
      claims: [{ id: "claim-old", couponId: "c1", userId: "u1", sessionId: "s0", expiresAt: stale }],
    });

    const claimed = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(claimed.ok).toBe(true);
    // The expired row is gone, its use went back, and this checkout holds the
    // one use the limit allows.
    expect(store.claims.map((row) => row.sessionId)).toEqual(["s1"]);
    expect(store.usages[0].count).toBe(1);

    // The cron sweep that runs afterwards finds nothing to hand back twice.
    expect(await sweepExpiredCouponClaims({ prisma: asPrismaClient(prisma) })).toBe(0);
    expect(store.usages[0].count).toBe(1);
  });

  it("leaves a live claim alone when it hands back the buyer's expired ones", async () => {
    // Only rows whose expiry has passed go back. A live claim is a use the buyer
    // holds right now, and handing it back would let the same code be spent on
    // two checkouts at once.
    const stale = new Date(Date.now() - CLAIM_TTL_MS - 1000);
    const live = new Date(Date.now() + CLAIM_TTL_MS);
    const { prisma, store } = makePrisma({
      claims: [
        { id: "claim-old", couponId: "c1", userId: "u1", sessionId: "s0", expiresAt: stale },
        { id: "claim-live", couponId: "c1", userId: "u1", sessionId: "s-live", expiresAt: live },
      ],
    });

    const claimed = await claimWith({ ...base, prisma, perUserLimit: 3 });

    expect(claimed.ok).toBe(true);
    expect(store.claims.map((row) => row.sessionId).sort()).toEqual(["s-live", "s1"]);
    // Two held uses: the live claim and this one.
    expect(store.usages[0].count).toBe(2);
  });

  it("does not hand back another buyer's expired claim", async () => {
    // The sweep here is narrowed to one buyer. Without that filter it would
    // delete other buyers' rows for the code and move their allowances.
    const stale = new Date(Date.now() - CLAIM_TTL_MS - 1000);
    const { prisma, store } = makePrisma({
      claims: [{ id: "claim-u2", couponId: "c1", userId: "u2", sessionId: "s-other", expiresAt: stale }],
    });

    const claimed = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(claimed.ok).toBe(true);
    expect(store.claims.some((row) => row.sessionId === "s-other")).toBe(true);
  });

  it("does not count the replaced checkout against the buyer who is replacing it", async () => {
    // The buyer changes their cart and checks out again with the same code. Their
    // own earlier session holds a use, and it must not read as a second one: the
    // 409 used to come back before the old claim was released, so every retry
    // failed until the claim expired.
    const { prisma } = makePrisma();
    await claimWith({ ...base, prisma, perUserLimit: 1 });

    const replacing = await claimWith({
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
    await claimWith({ ...base, prisma, perUserLimit: 1 });

    const third = await claimWith({
      couponId: "c1",
      userId: "u1",
      sessionId: "s3",
      replacedSessionId: "s2",
      prisma,
      perUserLimit: 1,
    });

    expect(third).toEqual({ ok: false, reason: "per-user" });
  });

  it("refuses on the count even when the allowance document has drifted", async () => {
    // The admission check counted live claims while the seed counted every row,
    // so the two could answer differently about the same buyer. A document that
    // says zero here is the state the old code depended on: the check admitted
    // the buyer and the next conditional update was the only thing that refused.
    // Both read countHeldCouponUses now, so the answer no longer depends on which
    // of the two the checkout reaches.
    //
    // The holding here is a redemption, not an expired claim: the claim path now
    // hands the buyer's expired rows back before either reader runs, so an
    // expired row no longer reaches this decision at all.
    const { prisma, store } = makePrisma({ redemptions: [{ couponId: "c1", userId: "u1" }] });
    store.usages.push({ couponId: "c1", userId: "u1", count: 0 });

    const result = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(result).toEqual({ ok: false, reason: "per-user" });
    expect(store.claims.some((row) => row.sessionId === "s1")).toBe(false);
  });

  it("counts an expired claim nobody has swept against the code's cap", async () => {
    // The cap is read from the same claim rows as the per-user limit. Counting
    // only live ones let the code be oversold by one per expired row the sweep
    // had not reached, and the completion path then refused the payment.
    const stale = new Date(Date.now() - CLAIM_TTL_MS - 1000);
    const { prisma } = makePrisma({
      claims: [{ id: "claim-old", couponId: "c1", userId: "u2", sessionId: "s0", expiresAt: stale }],
      usedCount: 1,
    });

    const result = await claimWith({ ...base, prisma, maxUses: 2, usedCount: 1 });

    expect(result).toEqual({ ok: false, reason: "cap" });
  });

  it("says the code is finished when the buyer is over both limits", async () => {
    // A buyer who has redeemed the code (per-user limit 1) asking a code with no
    // uses left either. This site asked the buyer's allowance first, so it
    // answered "per-user" while the next buyer to ask the same code was told
    // "cap": the same state, two answers, decided by who asked. No use was let
    // through either way - the sentence is what was wrong.
    const { prisma } = makePrisma({
      redemptions: [{ couponId: "c1", userId: "u1" }],
      usedCount: 2,
    });

    const result = await claimWith({ ...base, prisma, perUserLimit: 1, maxUses: 2, usedCount: 2 });

    expect(result).toEqual({ ok: false, reason: "cap" });
  });

  it("takes the expiry it is given, so a long checkout keeps its claim", async () => {
    const { prisma, store } = makePrisma();
    const expiresAt = new Date(Date.now() + 90 * 60 * 1000);

    await claimWith({ ...base, prisma, perUserLimit: 1, expiresAt });

    expect(store.claims[0].expiresAt).toBe(expiresAt);
  });

  it("refuses when the code's global cap is held by claims", async () => {
    const { prisma } = makePrisma({ usedCount: 2 });

    const result = await claimWith({
      ...base,
      prisma,
      maxUses: 3,
    });
    expect(result.ok).toBe(true);

    const next = await claimWith({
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

    await claimWith({ ...base, prisma, perUserLimit: 1 });
    const again = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(again.ok).toBe(true);
    expect(store.claims).toHaveLength(1);
  });
});

describe("release paths", () => {
  it("gives the use back when a session is replaced or cancelled", async () => {
    const { prisma, store } = makePrisma();
    await claimWith({ ...base, prisma, perUserLimit: 1 });

    const released = await releaseCouponClaim({ prisma: asPrismaClient(prisma), sessionId: "s1" });
    const afterRelease = await claimWith({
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

    await expect(releaseCouponClaim({ prisma: asPrismaClient(prisma), sessionId: "never" })).resolves.toBe(0);
  });

  it("records a give-back that matched nothing, and names the use it was for", async () => {
    // The count was dropped, so this read exactly like a give-back that worked.
    // It matches nothing when the counter is already at zero, and the use this
    // call was for is the only thing that says which of the two faults it was.
    const { prisma } = makePrisma(); // no allowance document at all
    const logger = (globalThis as any).__couponLogger;
    logger.warning.mockClear();

    await giveBackCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1", claimRef: "s1" });

    expect(logger.warning).toHaveBeenCalledTimes(1);
    const message = String(logger.warning.mock.calls[0][0]);
    expect(message).toContain("coupon c1");
    expect(message).toContain("buyer u1");
    expect(message).toContain("for s1");
    expect(message).toContain("already at zero");
  });

  it("says nothing when the give-back matched", async () => {
    const { prisma, store } = makePrisma();
    store.usages.push({ couponId: "c1", userId: "u1", count: 1 });
    const logger = (globalThis as any).__couponLogger;
    logger.warning.mockClear();

    await giveBackCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1", claimRef: "s1" });

    expect(store.usages[0].count).toBe(0);
    expect(logger.warning).not.toHaveBeenCalled();
  });

  it("names the swept session when a swept claim's use was already gone", async () => {
    // The sweep is the path where the claim and the use can part company: the row
    // is there, the counter is already back to zero, and only the session says
    // which claim gave nothing back.
    const stale = new Date(Date.now() - 1000);
    const { prisma, store } = makePrisma({
      claims: [{ id: "old", couponId: "c1", userId: "u1", sessionId: "s-old", expiresAt: stale }],
    });
    store.usages.push({ couponId: "c1", userId: "u1", count: 0 });
    const logger = (globalThis as any).__couponLogger;
    logger.warning.mockClear();

    await sweepExpiredCouponClaims({ prisma: asPrismaClient(prisma) });

    expect(logger.warning).toHaveBeenCalledTimes(1);
    expect(String(logger.warning.mock.calls[0][0])).toContain("for s-old");
  });

  it("names the session when a released claim's use was already gone", async () => {
    // The path every cancelled, failed and expired checkout takes. It holds the
    // session id already, so a record that says the use had no reference would
    // be dropping the one thing the reader needs.
    const fresh = new Date(Date.now() + CLAIM_TTL_MS);
    const { prisma, store } = makePrisma({
      claims: [{ id: "live", couponId: "c1", userId: "u1", sessionId: "s1", expiresAt: fresh }],
    });
    store.usages.push({ couponId: "c1", userId: "u1", count: 0 });
    const logger = (globalThis as any).__couponLogger;
    logger.warning.mockClear();

    expect(await releaseCouponClaim({ prisma: asPrismaClient(prisma), sessionId: "s1" })).toBe(1);

    expect(logger.warning).toHaveBeenCalledTimes(1);
    expect(String(logger.warning.mock.calls[0][0])).toContain("for s1");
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

    const removed = await sweepExpiredCouponClaims({ prisma: asPrismaClient(prisma) });

    expect(removed).toBe(1);
    expect(store.claims.map((claim) => claim.id)).toEqual(["new"]);
  });
});

describe("a swept claim and its use", () => {
  it("hands the use back inside a transaction with the delete", async () => {
    // The row going and the use coming back are one fact. Without a transaction a
    // crash between the two writes leaves the row deleted and the document still
    // counting the use: a buyer one use short, and nothing that reports it, since
    // the delete is what the count was read from.
    const stale = new Date(Date.now() - 1000);
    const { prisma, store } = makePrisma({
      claims: [{ id: "old", couponId: "c1", userId: "u1", sessionId: "s-old", expiresAt: stale }],
    });
    store.usages.push({ couponId: "c1", userId: "u1", count: 1 });

    const depth = { value: 0 };
    const seen: number[] = [];
    const remove = prisma.coupon_claims.deleteMany.getMockImplementation()!;
    const giveBack = prisma.coupon_user_usage.updateMany.getMockImplementation()!;
    prisma.coupon_claims.deleteMany.mockImplementation(async (args: any) => {
      seen.push(depth.value);
      return remove(args);
    });
    prisma.coupon_user_usage.updateMany.mockImplementation(async (args: any) => {
      seen.push(depth.value);
      return giveBack(args);
    });
    (prisma as any).$transaction = async (fn: any) => {
      depth.value += 1;
      try {
        return await fn(asTransactionHandle(prisma));
      } finally {
        depth.value -= 1;
      }
    };

    expect(await sweepExpiredCouponClaims({ prisma: asPrismaClient(prisma) })).toBe(1);

    // Both writes, both inside the transaction, and the use actually moved.
    expect(seen).toEqual([1, 1]);
    expect(store.usages[0].count).toBe(0);
  });

  it("opens no transaction of its own on the checkout's", async () => {
    // The claim path is already inside the checkout's transaction, and Mongo has
    // no nested ones. It passes that transaction through instead.
    const stale = new Date(Date.now() - 1000);
    const { prisma, store } = makePrisma({
      claims: [{ id: "old", couponId: "c1", userId: "u1", sessionId: "s-old", expiresAt: stale }],
    });
    store.usages.push({ couponId: "c1", userId: "u1", count: 1 });
    const transaction = jest.fn();
    (prisma as any).$transaction = transaction;

    const claimed = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(claimed.ok).toBe(true);
    expect(transaction).not.toHaveBeenCalled();
    expect(store.usages[0].count).toBe(1);
  });
});

describe("the buyer's allowance", () => {
  it("creates it on a buyer's first use, so a brand-new buyer can still claim", async () => {
    const { prisma, store } = makePrisma();

    const claim = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(claim.ok).toBe(true);
    expect(store.usages).toEqual([{ couponId: "c1", userId: "u1", count: 1 }]);
  });

  it("lets exactly two of three checkouts that start together take a limit of two", async () => {
    // Three checkouts on three different products, which is the ordinary case:
    // nothing else in the transaction contends, so the allowance document is the
    // only thing that can serialize them. All three reach their insert before any
    // of them has a document, which is the window the row was reproduced in.
    const { prisma, store } = makePrisma();
    const realCreate = prisma.coupon_user_usage.create;
    const waiting: Array<() => void> = [];
    prisma.coupon_user_usage.create = jest.fn(async (args: any) => {
      await new Promise<void>((resolve) => waiting.push(resolve));
      return realCreate(args);
    });

    // The checkout transaction, modelled the way MongoDB behaves: once a write
    // inside it raises a duplicate key, the transaction is aborted and every
    // later operation on it fails with P2028. The first version of this code
    // caught that duplicate key and kept writing, which is how a clean refusal
    // left as a 500 - and it is why the interleaving looked green.
    const aborted = { value: false };
    const abortedError = () =>
      Object.assign(new Error("Transaction has been aborted"), { code: "P2028" });
    const tx = {
      ...prisma,
      coupon_user_usage: {
        ...prisma.coupon_user_usage,
        updateMany: jest.fn(async (args: any) => {
          if (aborted.value) throw abortedError();
          return prisma.coupon_user_usage.updateMany(args);
        }),
        create: jest.fn(async (args: any) => {
          if (aborted.value) throw abortedError();
          try {
            return await realCreate(args);
          } catch (error) {
            if ((error as any).code === "P2002") aborted.value = true;
            throw error;
          }
        }),
      },
      coupon_claims: {
        ...prisma.coupon_claims,
        upsert: jest.fn(async (args: any) => {
          if (aborted.value) throw abortedError();
          return prisma.coupon_claims.upsert(args);
        }),
      },
    };

    const checkout = (sessionId: string) =>
      (async () => {
        // payment.ts creates the document before the transaction opens and
        // claims inside it, so the two steps use different clients.
        await ensureCouponUsageDocument({
          prisma: asPrismaClient(prisma),
          couponId: base.couponId,
          userId: base.userId,
          perUserLimit: 2,
        });
        return claimCouponForCheckout({
          ...base,
          sessionId,
          prisma: asTransactionClient(tx),
          perUserLimit: 2,
        });
      })();

    const runs = [checkout("s1"), checkout("s2"), checkout("s3")];
    for (let spins = 0; spins < 200 && waiting.length < 3; spins++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(waiting).toHaveLength(3);
    for (const open of waiting) open();
    const results = await Promise.all(runs);

    const accepted = results.filter((result) => result.ok);
    const refused = results.filter((result) => !result.ok);
    expect(accepted).toHaveLength(2);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ reason: "per-user" });
    // One document at two. Three claims against a document that says one was the
    // defect: the count is the number of uses that were actually held.
    expect(store.usages).toHaveLength(1);
    expect(store.usages[0].count).toBe(2);
    expect(store.claims).toHaveLength(2);
  });

  it("seeds the allowance from what a buyer used before it existed", async () => {
    const { prisma, store } = makePrisma({ redemptions: [{ couponId: "c1", userId: "u1" }] });

    const claim = await claimWith({ ...base, prisma, perUserLimit: 2 });
    const second = await claimWith({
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
    await claimWith({ ...base, prisma: paid.prisma, perUserLimit: 1 });
    // What completeOrders does with the claim when the money arrives: delete it
    // and write the redemption in one transaction (shared.ts). The claim side of
    // that pair is the whole of the allowance's part - the use is spent, so the
    // count stays where it is.
    await paid.prisma.coupon_claims.deleteMany({ where: { sessionId: "s1" } });

    // Paid: the use is spent, so a second checkout is still refused.
    expect(paid.store.usages[0].count).toBe(1);
    const afterPayment = await claimWith({
      ...base,
      sessionId: "s2",
      prisma: paid.prisma,
      perUserLimit: 1,
    });
    expect(afterPayment.ok).toBe(false);

    // Cancelled: the use comes back with the claim, so the buyer can try again.
    const cancelled = makePrisma();
    await claimWith({ ...base, prisma: cancelled.prisma, perUserLimit: 1 });
    await releaseCouponClaim({ prisma: asPrismaClient(cancelled.prisma), sessionId: "s1" });

    const afterRelease = await claimWith({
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

    await sweepExpiredCouponClaims({ prisma: asPrismaClient(prisma) });

    expect(store.usages[0].count).toBe(0);
    const claim = await claimWith({ ...base, prisma, perUserLimit: 1 });
    expect(claim.ok).toBe(true);
  });

  it("seeds the allowance from every claim row, so the sweep cannot leave it low", async () => {
    // One claim that expired unswept and one live claim: the seed counts both,
    // and the sweep hands back exactly the one row it removes. At master the
    // seed counted the live claim only, so the stored count sat one below the
    // rows the give-back would move - the per-user limit failed open.
    const stale = new Date(Date.now() - 1000);
    const fresh = new Date(Date.now() + CLAIM_TTL_MS);
    const { prisma, store } = makePrisma({
      claims: [
        { id: "old", couponId: "c1", userId: "u1", sessionId: "s-old", expiresAt: stale },
        { id: "live", couponId: "c1", userId: "u1", sessionId: "s-live", expiresAt: fresh },
      ],
    });

    await ensureCouponUsageDocument({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1", perUserLimit: 3 });
    expect(store.usages[0].count).toBe(2);

    await sweepExpiredCouponClaims({ prisma: asPrismaClient(prisma) });
    expect(store.usages[0].count).toBe(1);
  });

  it("seeds a buyer with redemptions and no claim once, and never again", async () => {
    // A regression pin, not a red-first case: the seed already counted
    // redemption rows and still does. The second call finds the document and
    // returns, which is what makes a wrong count permanent rather than a blip -
    // the seed never repairs it.
    const { prisma, store } = makePrisma({ redemptions: [{ couponId: "c1", userId: "u1" }] });

    await ensureCouponUsageDocument({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1", perUserLimit: 3 });
    expect(store.usages[0].count).toBe(1);

    await ensureCouponUsageDocument({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1", perUserLimit: 3 });
    expect(store.usages).toHaveLength(1);
    expect(store.usages[0].count).toBe(1);
  });
});

describe("a buyer whose checkout is replaced", () => {
  it("moves the use instead of giving it back twice", async () => {
    // The old claim is deleted by the new checkout, and closeReplacedSession
    // releases the same session afterwards. When both gave the use back the
    // buyer's allowance went below what they actually hold: the reviewer measured
    // count 1 against two holdings, which is a free extra use.
    const { prisma, store } = makePrisma();
    await claimWith({ ...base, sessionId: "b", prisma, perUserLimit: 2 });

    const replacement = await claimWith({
      ...base,
      sessionId: "c",
      replacedSessionId: "b",
      prisma,
      perUserLimit: 2,
    });

    expect(replacement.ok).toBe(true);
    expect(store.usages[0].count).toBe(1);
    expect(store.claims.map((claim) => claim.sessionId)).toEqual(["c"]);

    // The release that runs after the commit, and the sweep that runs if it
    // does not, both find nothing to give back.
    await releaseCouponClaim({ prisma: asPrismaClient(prisma), sessionId: "b" });
    expect(store.usages[0].count).toBe(1);
    expect(await sweepExpiredCouponClaims({ prisma: asPrismaClient(prisma), now: Date.now() + 60 * 1000 })).toBe(0);
    expect(store.usages[0].count).toBe(1);
  });
});

describe("a counter that is already at the limit", () => {
  it("refuses the buyer instead of throwing", async () => {
    // A cancellation that returned the redemption but not the use leaves the
    // counter high. The insert that used to follow a failed conditional update
    // then hit the unique key, and a duplicate key inside a MongoDB transaction
    // aborts it: the buyer got a 500 where they should have been told the code
    // is used. Nothing inserts over a document that is already there.
    const { prisma, store } = makePrisma();
    store.usages.push({ couponId: "c1", userId: "u1", count: 1 });

    const claim = await claimWith({ ...base, prisma, perUserLimit: 1 });

    expect(claim).toEqual({ ok: false, reason: "per-user" });
    expect(prisma.coupon_user_usage.create).not.toHaveBeenCalled();
  });
});

describe("a coupon use with no buyer attached", () => {
  it("refuses the claim instead of filtering on the coupon alone", async () => {
    // Prisma drops an undefined field from a where clause, so every filter in
    // here would have narrowed to the coupon and moved every buyer's allowance
    // for it. Nothing is written and the answer is not a limit being hit.
    const { prisma, store } = makePrisma({});

    const result = await claimCouponForCheckout({
      prisma: asPrismaClient(prisma),
      couponId: "c1",
      userId: undefined as any,
      sessionId: "s1",
      perUserLimit: 1,
    });

    expect(result).toEqual({ ok: false, reason: "no-user" });
    expect(prisma.coupon_user_usage.updateMany).not.toHaveBeenCalled();
    expect(prisma.coupon_claims.upsert).not.toHaveBeenCalled();
    expect(store.claims).toHaveLength(0);
  });

  it("does not give a use back, or take one, when there is no user to move it for", async () => {
    const { prisma, store } = makePrisma({
      claims: [
        { id: "claim-1", couponId: "c1", userId: "u1", sessionId: "s1", expiresAt: new Date(Date.now() + 60000) },
      ],
    });
    store.usages.push({ couponId: "c1", userId: "u1", count: 1 });

    await giveBackCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: undefined as any });
    await retakeCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: undefined as any });

    expect(prisma.coupon_user_usage.updateMany).not.toHaveBeenCalled();
    expect(store.usages).toEqual([{ couponId: "c1", userId: "u1", count: 1 }]);
  });
});

describe("taking a use back with no claim in hand", () => {
  // Row 750: the increment had no ceiling, and it is on the money path now that
  // completion calls it for a claim the sweep already removed. The ceiling is the
  // number of rows that justify a use - one redemption or one claim each - so the
  // count can never be pushed above the rows behind it, however many times the
  // call runs for the same use.
  const usage = (count: number) => ({ couponId: "c1", userId: "u1", count });

  it("takes the use back when the rows say the allowance is one short", async () => {
    const { prisma, store } = makePrisma({ redemptions: [{ couponId: "c1", userId: "u1" }] });
    store.usages.push(usage(0));

    await retakeCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1" });

    // One redemption row, one use: the count lands on the row that justifies it.
    expect(store.usages).toEqual([usage(1)]);
  });

  it("adds nothing the second time, because the rows did not change", async () => {
    const { prisma, store } = makePrisma({ redemptions: [{ couponId: "c1", userId: "u1" }] });
    store.usages.push(usage(0));

    await retakeCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1" });
    await retakeCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1" });

    // Two calls for one use: the allowance is the rows, not the calls. Without the
    // ceiling this reads 2 and the buyer loses a use of the code for good.
    expect(store.usages).toEqual([usage(1)]);
  });

  it("counts a claim the buyer still holds as a use this call may add", async () => {
    const { prisma, store } = makePrisma({
      redemptions: [{ couponId: "c1", userId: "u1" }],
      claims: [
        { id: "claim-1", couponId: "c1", userId: "u1", sessionId: "s2", expiresAt: new Date(Date.now() + 60000) },
      ],
    });
    store.usages.push(usage(1));

    await retakeCouponUse({ prisma: asPrismaClient(prisma), couponId: "c1", userId: "u1" });

    // Two rows, two uses: the ceiling is the rows, not the redemptions alone.
    expect(store.usages).toEqual([usage(2)]);
  });
});

describe("a per-user limit switched on while a claim is in flight", () => {
  // A code can go from no per-user limit to a limit while checkouts are already
  // holding claims. Those buyers hold a claim row and no allowance document,
  // because the document is only created for a code that has a limit, so the
  // first seed they meet runs with their own claim already on the books - the
  // one case where the seed's own-session exclusion used to matter.
  it("counts the claim the buyer already holds once, and the count is one", async () => {
    const { prisma, store } = makePrisma();
    await claimWith({ ...base, prisma, perUserLimit: null });
    expect(store.usages).toHaveLength(0);
    expect(store.claims).toHaveLength(1);

    // The code now has a limit, and the same checkout asks again.
    const again = await claimWith({ ...base, prisma, perUserLimit: 2 });

    expect(again.ok).toBe(true);
    expect(store.usages).toHaveLength(1);
    expect(store.usages[0].count).toBe(1);
    expect(store.claims).toHaveLength(1);
  });

  it("counts two held claims as two uses when the limit arrives", async () => {
    const { prisma, store } = makePrisma();
    await claimWith({ ...base, prisma, perUserLimit: null });
    await claimWith({ ...base, sessionId: "s2", prisma, perUserLimit: null });
    expect(store.usages).toHaveLength(0);
    expect(store.claims).toHaveLength(2);

    const third = await claimWith({ ...base, sessionId: "s3", prisma, perUserLimit: 3 });

    expect(third.ok).toBe(true);
    expect(store.usages[0].count).toBe(3);
    expect(store.claims).toHaveLength(3);
  });

  it("refuses the second checkout when the limit that arrives is one", async () => {
    const { prisma, store } = makePrisma();
    await claimWith({ ...base, prisma, perUserLimit: null });

    const second = await claimWith({ ...base, sessionId: "s2", prisma, perUserLimit: 1 });

    expect(second).toEqual({ ok: false, reason: "per-user" });
    expect(store.usages[0].count).toBe(1);
    expect(store.claims).toHaveLength(1);
  });

  it("moves the use instead of charging twice when it replaces its own session", async () => {
    const { prisma, store } = makePrisma();
    await claimWith({ ...base, prisma, perUserLimit: null });

    const replacing = await claimWith({
      couponId: "c1",
      userId: "u1",
      sessionId: "s2",
      replacedSessionId: "s1",
      prisma,
      perUserLimit: 2,
    });

    expect(replacing.ok).toBe(true);
    expect(store.usages[0].count).toBe(1);
    expect(store.claims.map((claim) => claim.sessionId)).toEqual(["s2"]);
  });
});
