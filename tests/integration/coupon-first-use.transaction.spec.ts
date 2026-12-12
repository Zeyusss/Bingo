/**
 * The first use of a coupon whose row has no counter, against a real MongoDB
 * replica set.
 *
 * Why this file exists: the write is a raw `update` command because Prisma cannot
 * match an absent field, and the whole claim - that `{ usedCount: null }` selects
 * the row and `nModified` is 1 - is a property of the database and the driver, not
 * of the code. A mocked client agrees with any command it is handed, so a unit test
 * can only pin the shape of the command; this file is what says the command does
 * what the shape claims.
 *
 * It also holds the property that makes the write safe to keep inside the claim:
 * a raw command sent through a transaction handle joins the session, so a claim that
 * rolls back does not leave a use taken. That is not documented by Prisma - it is
 * true on this stack (client 6.13.0, engine 6.10.1, mongod 7.0.x) and nothing
 * promises the next version keeps it, which is why it is asserted rather than
 * assumed.
 *
 * Needs a replica set, because transactions do:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { Prisma, PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

// Deliberately not falling back to DATABASE_URL: this test empties the collection
// it uses, and a fallback would point it at whatever database the service is
// configured for. Unset means the suite fails, loudly.
const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let takeFirstCouponUse: (client: any, couponId: string) => Promise<boolean>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const OLD = "2020-01-01T00:00:00Z";

// A coupon as the code that wrote it before the column existed left it: no
// `usedCount` key at all. `usedCount: null` is passed only by the case that wants
// an explicit null, which Mongo matches the same way.
const insertCoupon = async (usedCount?: number | null) => {
  const _id = hexId();
  // Typed as the JSON it is, not as a bag of unknowns: the raw insert takes
  // EJSON, and `Record<string, unknown>` says nothing about that - which is how
  // this file stopped compiling the day it was read by a compiler at all. The
  // optional counter is spread in because InputJsonObject's index signature is
  // readonly.
  const document: Prisma.InputJsonObject = {
    _id: { $oid: _id },
    public_name: "Legacy 10",
    discountType: "percentage",
    discountValue: 10,
    discountCode: `LEGACY-${_id.slice(-6)}`,
    sellerId: { $oid: hexId() },
    maxUses: 5,
    createdAt: { $date: OLD },
    updatedAt: { $date: OLD },
    ...(usedCount !== undefined ? { usedCount } : {}),
  };
  const res: any = await prisma.$runCommandRaw({ insert: "discount_codes", documents: [document] });
  if (res.n !== 1) throw new Error(`insert failed: ${JSON.stringify(res)}`);
  return _id;
};

const readCoupon = async (couponId: string) => {
  const res: any = await prisma.$runCommandRaw({
    find: "discount_codes",
    filter: { _id: { $oid: couponId } },
  });
  return res.cursor.firstBatch[0];
};

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/coupon-first-use.transaction.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "A standalone mongod has no transactions, and the first use is written inside one.",
    );
  }
  // The client reads the URL when the module is loaded, so this has to be set first,
  // and both modules are required here rather than imported at the top of the file
  // for that reason.
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ takeFirstCouponUse } = require("../../apps/order-service/src/utils/coupon-data"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.$runCommandRaw({ delete: "discount_codes", deletes: [{ q: {}, limit: 0 }] });
  await prisma.$runCommandRaw({ delete: "coupon_redemptions", deletes: [{ q: {}, limit: 0 }] });
});

it("writes the first use onto a row whose counter is absent, and modifies one row", async () => {
  const couponId = await insertCoupon();

  const counted = await prisma.$transaction((tx) => takeFirstCouponUse(tx, couponId));

  // The claim in the code, measured: the filter matched the absent field, the write
  // set it, and the count the caller decides on is 1.
  expect(counted).toBe(true);
  expect((await readCoupon(couponId)).usedCount).toBe(1);
});

it("does not match a row that already has a counter, so a later use is not written as the first", async () => {
  const zero = await insertCoupon(0);
  const four = await insertCoupon(4);
  const explicitNull = await insertCoupon(null);

  const onZero = await prisma.$transaction((tx) => takeFirstCouponUse(tx, zero));
  const onFour = await prisma.$transaction((tx) => takeFirstCouponUse(tx, four));
  const onNull = await prisma.$transaction((tx) => takeFirstCouponUse(tx, explicitNull));

  // A null filter is not a filter that matches everything: a present 0 is not
  // absent, and taking it as the first use would reset a counter that has moved.
  expect(onZero).toBe(false);
  expect(onFour).toBe(false);
  expect((await readCoupon(zero)).usedCount).toBe(0);
  expect((await readCoupon(four)).usedCount).toBe(4);
  // An explicit null is the same state as absent, which is what the read-side
  // helper has always treated it as.
  expect(onNull).toBe(true);
  expect((await readCoupon(explicitNull)).usedCount).toBe(1);
});

it("takes the first use once: the second writer modifies nothing", async () => {
  const couponId = await insertCoupon();

  const first = await prisma.$transaction((tx) => takeFirstCouponUse(tx, couponId));
  const second = await prisma.$transaction((tx) => takeFirstCouponUse(tx, couponId));

  expect(first).toBe(true);
  expect(second).toBe(false);
  expect((await readCoupon(couponId)).usedCount).toBe(1);
});

it("rolls the first use back with the transaction it ran in", async () => {
  // The write joins the claim's session, so a claim that aborts does not leave the
  // use taken. If a driver ever stops attaching the session, the write still lands
  // and every other case here still passes - this is the only one that would notice.
  const couponId = await insertCoupon();

  await expect(
    prisma.$transaction(async (tx) => {
      expect(await takeFirstCouponUse(tx, couponId)).toBe(true);
      throw new Error("abort");
    }),
  ).rejects.toThrow("abort");

  const row = await readCoupon(couponId);
  expect(row.usedCount).toBeUndefined();
});

it("seeds the counter from the coupon's redemption rows, and only that coupon's", async () => {
  const couponId = await insertCoupon();
  const otherId = await insertCoupon();
  const row = (id: string) => ({
    _id: { $oid: hexId() },
    couponId: { $oid: id },
    userId: { $oid: hexId() },
    createdAt: { $date: OLD },
  });
  const documents = [...Array.from({ length: 5 }, () => row(couponId)), row(otherId), row(otherId)];
  const inserted: any = await prisma.$runCommandRaw({ insert: "coupon_redemptions", documents });
  if (inserted.n !== documents.length) throw new Error(`insert failed: ${JSON.stringify(inserted)}`);

  const counted = await prisma.$transaction((tx) => takeFirstCouponUse(tx, couponId));

  // The counter is the history plus this use. Writing 1 here let a capped code
  // with a full history allow every use again.
  expect(counted).toBe(true);
  expect((await readCoupon(couponId)).usedCount).toBe(6);
  expect((await readCoupon(otherId)).usedCount).toBeUndefined();
});
