/**
 * The coupon-use hand-back on a refund that leaves the buyer with nothing (row 785),
 * against a real MongoDB replica set.
 *
 * Why: the cut's cases drive a hand-built tx over in-memory fakes, which model the
 * guard conditions but cannot show that Prisma compiles the wheres the way the fake
 * reads them. Two things are reasoned about there and measured here:
 *
 *   1. a real `deleteMany` under a concurrent writer - the count the database returns,
 *      and that only a count of 1 pushes a row to the hand-back;
 *   2. the `usedCount: { gte: removed.length }` guard paired with the second write that
 *      floors at 0 - the stored figure after each, including the case where the guard
 *      does not match.
 *
 * Needs a replica set:
 *   npm run test:integration:mongo -- tests/integration/coupon-refund-gives-use-back.spec.ts
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let releaseOrderRedemptions: any;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/coupon-refund-gives-use-back.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set; npm run test:integration:mongo starts one",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ releaseOrderRedemptions } = require("../../apps/order-service/src/utils/coupon-claim"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  for (const collection of [
    "discount_codes",
    "coupon_redemptions",
    "coupon_claims",
    "coupon_user_usage",
  ]) {
    await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
  }
});

const seedCoupon = async ({
  code,
  usedCount,
  maxUses = 100,
}: {
  code: string;
  usedCount: number | null;
  maxUses?: number | null;
}) => {
  const couponId = hexId();
  const doc: any = {
    _id: { $oid: couponId },
    public_name: "Refund 10",
    discountType: "percentage",
    discountValue: 10,
    discountCode: code,
    sellerId: { $oid: hexId() },
    maxUses,
    perUserLimit: null,
    createdAt: { $date: new Date("2026-01-01T00:00:00Z").toISOString() },
    updatedAt: { $date: new Date("2026-01-01T00:00:00Z").toISOString() },
  };
  if (usedCount !== null) doc.usedCount = usedCount;
  await prisma.$runCommandRaw({ insert: "discount_codes", documents: [doc] });
  return couponId;
};

const seedRedemptions = async ({
  couponId,
  orderId,
  userId,
  count,
}: {
  couponId: string;
  orderId: string;
  userId: string;
  count: number;
}) => {
  const ids = Array.from({ length: count }, () => hexId());
  if (count === 0) return ids;
  await prisma.$runCommandRaw({
    insert: "coupon_redemptions",
    documents: ids.map((id) => ({
      _id: { $oid: id },
      couponId: { $oid: couponId },
      userId: { $oid: userId },
      orderId: { $oid: orderId },
      createdAt: { $date: new Date("2026-02-01T00:00:00Z").toISOString() },
    })),
  });
  return ids;
};

const usedCountOf = async (couponId: string) => {
  const row = await prisma.discount_codes.findUnique({
    where: { id: couponId },
    select: { usedCount: true },
  });
  return row?.usedCount ?? null;
};

describe("a refund hands the coupon use back, measured", () => {
  it("counts a concurrent delete once: the row goes to the hand-back on count 1, and not on count 0", async () => {
    // Two callers read the same two rows and both try to delete them. The database
    // gives each delete to exactly one of them, so the hand-back must contain each row
    // once across the two calls - never twice, and never zero times because the other
    // caller's delete reported 0.
    const couponId = await seedCoupon({ code: "RACE10", usedCount: 2 });
    const orderId = hexId();
    const userId = hexId();
    await seedRedemptions({ couponId, orderId, userId, count: 2 });

    const run = () =>
      releaseOrderRedemptions({ tx: prisma, orderId, userId, couponCode: "RACE10" });
    const [first, second] = await Promise.all([run(), run()]);

    const handedBack = [...first, ...second];
    expect(handedBack).toHaveLength(2);
    expect(new Set(handedBack.map((row: any) => row.couponId))).toEqual(new Set([couponId]));
    // The rows are gone from the collection, and the counter moved by exactly the
    // number of rows the hand-back actually removed.
    expect(await prisma.coupon_redemptions.count({ where: { orderId } })).toBe(0);
    expect(await usedCountOf(couponId)).toBe(0);
  });

  it("does not push a row whose delete returned 0, even though the read saw it", async () => {
    // Deterministic version of the race: the caller reads two rows, another writer
    // removes one of them, and the delete for it comes back 0. The real delete runs
    // through the real client first, so the count the database returns is the one the
    // code branches on - the only thing wrapped is the call order.
    const couponId = await seedCoupon({ code: "GONE10", usedCount: 2 });
    const orderId = hexId();
    const userId = hexId();
    const [firstId] = await seedRedemptions({ couponId, orderId, userId, count: 2 });

    let stole = false;
    const tx = {
      coupon_redemptions: {
        findMany: (args: any) => prisma.coupon_redemptions.findMany(args),
        deleteMany: async (args: any) => {
          if (!stole) {
            stole = true;
            // The other writer gets there first, with the real delete.
            await prisma.coupon_redemptions.deleteMany({ where: { id: firstId } });
          }
          return prisma.coupon_redemptions.deleteMany(args);
        },
      },
      discount_codes: {
        updateMany: (args: any) => prisma.discount_codes.updateMany(args),
      },
      coupon_user_usage: {
        updateMany: (args: any) => prisma.coupon_user_usage.updateMany(args),
      },
    };

    const removed = await releaseOrderRedemptions({
      tx,
      orderId,
      userId,
      couponCode: "GONE10",
    });

    // One row was really removed by this call, so one row is handed back and the
    // counter moves by one - not by the two rows the read saw.
    expect(removed).toHaveLength(1);
    expect(await usedCountOf(couponId)).toBe(1);
  });

  it("decrements by the rows removed when the guard matches, and reports the stored figure", async () => {
    const couponId = await seedCoupon({ code: "GUARD10", usedCount: 5 });
    const orderId = hexId();
    const userId = hexId();
    await seedRedemptions({ couponId, orderId, userId, count: 2 });

    const removed = await releaseOrderRedemptions({
      tx: prisma,
      orderId,
      userId,
      couponCode: "GUARD10",
    });

    expect(removed).toHaveLength(2);
    expect(await usedCountOf(couponId)).toBe(3);
  });

  it("floors at zero when the counter is below the rows removed, and never goes negative", async () => {
    // The guard cannot match (usedCount 1 < 2 removed), so the second write floors the
    // row at 0. A decrement here would store -1, a figure every reader would then treat
    // as room for one more use.
    const couponId = await seedCoupon({ code: "FLOOR10", usedCount: 1 });
    const orderId = hexId();
    const userId = hexId();
    await seedRedemptions({ couponId, orderId, userId, count: 2 });

    const removed = await releaseOrderRedemptions({
      tx: prisma,
      orderId,
      userId,
      couponCode: "FLOOR10",
    });

    expect(removed).toHaveLength(2);
    expect(await usedCountOf(couponId)).toBe(0);
  });

  it("leaves the counter alone when neither write matches, and the rows are still given back", async () => {
    // usedCount 0 and 1 row removed: the guard (gte 1) cannot match and the floor (lt 1)
    // cannot match either, so both writes report 0 and the code logs. The redemption row
    // is still removed - the hand-back of the row does not depend on the counter.
    const couponId = await seedCoupon({ code: "ZERO10", usedCount: 0 });
    const orderId = hexId();
    const userId = hexId();
    await seedRedemptions({ couponId, orderId, userId, count: 1 });

    const removed = await releaseOrderRedemptions({
      tx: prisma,
      orderId,
      userId,
      couponCode: "ZERO10",
    });

    expect(removed).toHaveLength(1);
    expect(await usedCountOf(couponId)).toBe(0);
    expect(await prisma.coupon_redemptions.count({ where: { orderId } })).toBe(0);
  });

  it("gives nothing back for an order with no redemption rows", async () => {
    const couponId = await seedCoupon({ code: "NONE10", usedCount: 3 });

    const removed = await releaseOrderRedemptions({
      tx: prisma,
      orderId: hexId(),
      userId: hexId(),
      couponCode: "NONE10",
    });

    expect(removed).toEqual([]);
    expect(await usedCountOf(couponId)).toBe(3);
  });
});
