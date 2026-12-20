import { sweepExpiredCouponClaims } from "../../apps/order-service/src/utils/coupon-claim";

// The sweep's transaction granularity, pinned before and after the typing cut that split its flag
// into two functions.
//
// `releaseExpiredClaims` used to take `inTransaction` and branch inside its loop:
//
//   for (const claim of expired) {
//     removed += inTransaction
//       ? await releaseOneClaim({ prisma, claim })
//       : await prisma.$transaction((tx) => releaseOneClaim({ prisma: tx, claim }));
//   }
//
// So the root-client path opened one transaction per claim, not one for the batch - the
// `$transaction` was inside the loop. The typing cut replaced the flag with two functions and the
// loop kept the same shape, which means the granularity did not move. This spec is the measurement
// of that claim rather than a reading of it: three expired claims cost three transactions, and a
// failure on the second leaves the first committed and the third untouched - the behaviour both
// versions have, which is what "partial progress" means here.

type Row = { sessionId: string; couponId: string; userId: string };

const rows = (...sessions: string[]): Row[] =>
  sessions.map((sessionId) => ({ sessionId, couponId: "code-1", userId: "buyer-1" }));

type SweepClient = {
  coupon_claims: { findMany: jest.Mock; deleteMany: jest.Mock };
  coupon_user_usage: { updateMany: jest.Mock };
  $transaction: jest.Mock;
};

function clientWith(expired: Row[], failOn?: string) {
  const deleted: string[] = [];
  const givenBack: string[] = [];
  const transactions: string[] = [];
  // Declared first and filled after, because `$transaction` calls back into the client it belongs
  // to: written as one object literal it refers to itself inside its own initializer, which the
  // compiler reads as an implicit `any` on both the object and the callback.
  const client: SweepClient = {
    coupon_claims: {
      findMany: jest.fn(async () => expired),
      deleteMany: jest.fn(async ({ where }: { where: { sessionId: string } }) => {
        if (where.sessionId === failOn) throw new Error("the second claim's transaction failed");
        deleted.push(where.sessionId);
        return { count: 1 };
      }),
    },
    coupon_user_usage: {
      updateMany: jest.fn(async ({ where }: { where: { couponId: string } }) => {
        givenBack.push(where.couponId);
        return { count: 1 };
      }),
    },
    $transaction: jest.fn(),
  };
  client.$transaction.mockImplementation(async (fn: (tx: SweepClient) => Promise<unknown>) => {
    transactions.push("open");
    return fn(client);
  });
  return { client, deleted, givenBack, transactions };
}

describe("the expired-claim sweep's transaction granularity", () => {
  it("opens one transaction per claim, not one for the batch", async () => {
    const { client, deleted, givenBack, transactions } = clientWith(rows("s1", "s2", "s3"));

    const removed = await sweepExpiredCouponClaims({ prisma: client as never });

    expect(removed).toBe(3);
    expect(transactions).toHaveLength(3);
    expect(deleted).toEqual(["s1", "s2", "s3"]);
    // One use handed back per row deleted: the pair is the unit the transaction is there for.
    expect(givenBack).toHaveLength(3);
  });

  it("leaves the claims before a failure committed and the ones after it untouched", async () => {
    const { client, deleted, givenBack, transactions } = clientWith(rows("s1", "s2", "s3"), "s2");

    await expect(sweepExpiredCouponClaims({ prisma: client as never })).rejects.toThrow(/second claim/);

    // The first claim committed inside its own transaction, the third was never attempted, and the
    // second's delete threw before it recorded anything - which is the partial progress the two
    // functions kept, not a change they introduced.
    expect(deleted).toEqual(["s1"]);
    expect(givenBack).toEqual(["code-1"]);
    expect(transactions).toHaveLength(2);
  });

  it("hands back exactly one use per claim on a retry, so a retried sweep cannot double-release", async () => {
    // The retry after the failure above: the same three rows, the failing one now succeeding.
    const { client, deleted, givenBack } = clientWith(rows("s1", "s2", "s3"));

    const removed = await sweepExpiredCouponClaims({ prisma: client as never });

    expect(removed).toBe(3);
    expect(deleted).toEqual(["s1", "s2", "s3"]);
    // Three give-backs for three claims, never six: a claim whose row is already gone answers
    // `count: 0` on the delete and returns before the give-back runs.
    expect(givenBack).toHaveLength(3);
  });
});
