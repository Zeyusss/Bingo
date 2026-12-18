// Ending a session is one fact in two writes: the claim row goes, and the buyer's
// allowance takes the use back with it. Run them separately, a failure between
// them leaves the row deleted and the document still counting the use - the buyer
// is one use short, and nothing reports it, because the delete is what the count
// was read from. `releaseOneClaim` (the sweep's version) carries that sentence and
// a transaction; this is the release path every non-sale exit calls, and it had
// neither.
//
// The fake is a store with a transaction that actually rolls back, because the
// subject of the first case is what survives a throw.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});

type Claim = { sessionId: string; couponId: string; userId: string };

const claims: Claim[] = [];
const allowances = new Map<string, number>();
let giveBackFails = false;

const clauseMatches = (clause: Record<string, any>, row: Record<string, any>): boolean =>
  Object.entries(clause).every(([key, value]) => {
    if (value === undefined) return true;
    const cell = row[key];
    if (value && typeof value === "object") {
      if ("gte" in value) return typeof cell === "number" && cell >= value.gte;
      if ("gt" in value) return typeof cell === "number" && cell > value.gt;
      if ("lte" in value) return typeof cell === "number" && cell <= value.lte;
      if ("lt" in value) return typeof cell === "number" && cell < value.lt;
    }
    return (cell ?? null) === value;
  });

const client: any = {
  coupon_claims: {
    findUnique: async ({ where }: any) =>
      claims.find((claim) => claim.sessionId === where.sessionId) ?? null,
    deleteMany: async ({ where }: any) => {
      let removed = 0;
      for (let i = claims.length - 1; i >= 0; i -= 1) {
        if (claims[i].sessionId !== where.sessionId) continue;
        claims.splice(i, 1);
        removed += 1;
      }
      return { count: removed };
    },
  },
  coupon_claims_count: undefined,
  coupon_redemptions: { count: async () => 1 },
  coupon_user_usage: {
    updateMany: async ({ where, data }: any) => {
      if (giveBackFails) throw new Error("the allowance write failed");
      let matched = 0;
      for (const [key, count] of allowances) {
        const [couponId, userId] = key.split(":");
        if (!clauseMatches(where ?? {}, { couponId, userId, count })) continue;
        allowances.set(
          key,
          count + Number(data?.count?.increment ?? 0) - Number(data?.count?.decrement ?? 0),
        );
        matched += 1;
      }
      return { count: matched };
    },
  },
};

// A transaction that rolls back the way the database does: everything the callback
// did to these stores is undone when it throws. Without that, a case about a throw
// would be answered by the fake rather than by the code.
client.$transaction = async (work: any) => {
  const claimsBefore = claims.map((claim) => ({ ...claim }));
  const allowancesBefore = new Map(allowances);
  try {
    return await work(transactionView(client));
  } catch (error) {
    claims.length = 0;
    claims.push(...claimsBefore);
    allowances.clear();
    for (const [key, value] of allowancesBefore) allowances.set(key, value);
    throw error;
  }
};

import { releaseCouponClaim } from "../../apps/order-service/src/utils/coupon-claim";

const allowanceOf = (couponId: string, userId: string) => allowances.get(`${couponId}:${userId}`);

beforeEach(() => {
  claims.length = 0;
  allowances.clear();
  giveBackFails = false;
  claims.push({ sessionId: "s1", couponId: "coupon-1", userId: "buyer-1" });
  // The buyer holds one use for this coupon, and the claim in front of us is it.
  allowances.set("coupon-1:buyer-1", 1);
});

describe("releasing a claim", () => {
  it("puts the claim back when the give-back fails, so the next expiry can see it", async () => {
    // The failure the two writes have to survive together: the row is deleted and
    // the allowance write throws. On the untransacted version the row is gone and
    // the allowance still holds the use - one use short, with nothing left to read
    // it from and no job that can find it.
    giveBackFails = true;

    await expect(releaseCouponClaim({ prisma: client, sessionId: "s1" })).rejects.toThrow(
      "the allowance write failed",
    );

    expect(claims).toHaveLength(1);
    expect(allowanceOf("coupon-1", "buyer-1")).toBe(1);
  });

  it("deletes the claim and hands the use back when both writes land", async () => {
    await expect(releaseCouponClaim({ prisma: client, sessionId: "s1" })).resolves.toBe(1);

    expect(claims).toHaveLength(0);
    expect(allowanceOf("coupon-1", "buyer-1")).toBe(0);
  });

  it("hands nothing back for a claim that is already gone", async () => {
    // The sweep and the path that ends a session both get here. Deleting a claim
    // that is not there is not an error, and the use it never removed must not go
    // back.
    await releaseCouponClaim({ prisma: client, sessionId: "never" });

    expect(allowances.get("coupon-1:buyer-1")).toBe(1);
  });

  it("moves this buyer's allowance and not another buyer's", async () => {
    allowances.set("coupon-1:buyer-2", 1);

    await releaseCouponClaim({ prisma: client, sessionId: "s1" });

    expect(allowanceOf("coupon-1", "buyer-1")).toBe(0);
    expect(allowanceOf("coupon-1", "buyer-2")).toBe(1);
  });
});
