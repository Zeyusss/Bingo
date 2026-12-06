// The per-user coupon limit is held by one unique index. A deploy that generates
// the Prisma client but never runs `prisma db push` serves happily without it and
// the limit fails open, so the service checks the index as it starts.
import { assertCouponUsageIndex } from "../../apps/order-service/src/utils/coupon-usage-index";

const client = (answer: any) => ({
  $runCommandRaw: jest.fn(async () => answer),
});

const uniqueOnPair = {
  name: "coupon_user_usage_couponId_userId_key",
  unique: true,
  key: { couponId: 1, userId: 1 },
};

describe("assertCouponUsageIndex", () => {
  it("passes when the unique key on (couponId, userId) is there", async () => {
    const prisma = client({
      cursor: { firstBatch: [{ name: "_id_", key: { _id: 1 } }, uniqueOnPair] },
    });

    await expect(assertCouponUsageIndex(prisma)).resolves.toBe(
      "coupon_user_usage_couponId_userId_key",
    );
  });

  it("stops the boot when the collection has no unique key on the pair", async () => {
    // What a hand-made or half-migrated collection looks like: indexes, but none
    // of them decide between two checkouts that both found no document.
    const prisma = client({
      cursor: {
        firstBatch: [
          { name: "_id_", key: { _id: 1 } },
          { name: "couponId_1", key: { couponId: 1 } },
        ],
      },
    });

    await expect(assertCouponUsageIndex(prisma)).rejects.toThrow(
      /no unique index on \(couponId, userId\)/,
    );
  });

  it("stops the boot when the collection is not there at all", async () => {
    const prisma = {
      $runCommandRaw: jest.fn(async () => {
        throw new Error("ns does not exist");
      }),
    };

    await expect(assertCouponUsageIndex(prisma)).rejects.toThrow(/cannot be listed/);
  });

  it("does not take a unique index on something else for the one it needs", async () => {
    const prisma = client({
      cursor: {
        firstBatch: [{ name: "couponId_1", unique: true, key: { couponId: 1 } }],
      },
    });

    await expect(assertCouponUsageIndex(prisma)).rejects.toThrow(/no unique index/);
  });
});
