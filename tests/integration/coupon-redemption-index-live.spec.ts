/**
 * The coupon redemption key, against a real server.
 *
 * The unit spec drives a fake, and a fake answers with the shape the test wrote. What decides
 * whether this guard exists is what the server does: `createIndexes` refuses to build over
 * duplicate values, `listIndexes` returns the filter as a document, and a second row for one use
 * is refused with E11000 rather than with anything this code could have predicted. It also pins
 * the two measurements the code leans on: `{ dedupeKey: { $gt: "" } }` is readable through
 * Prisma's raw reply where `{ $type: "string" }` is not, and the duplicate inside a transaction
 * arrives as P2002 with the model named.
 *
 * It uses its own database. Proving the refusal means dropping the index, and dropping one
 * another spec relies on would be this file breaking that one.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
const url = process.env.MONGO_TEST_URL ?? "";

const isolatedUrl = (() => {
  const parsed = new URL(url);
  parsed.pathname = "/bingo_test_coupon_redemption_index";
  return parsed.toString();
})();

const COLLECTION = "coupon_redemptions";
const ARCHIVE = "coupon_redemption_dedupe_records";
const INDEX = "coupon_redemptions_one_use_per_key";

let prisma: any;
let ensureCouponRedemptionIndex: any;

const oid = (n: number) => n.toString(16).padStart(24, "0");
const COUPON = oid(3);
const BUYER = oid(2);
const ORDER = oid(1);
const key = (order = ORDER) => `o:${order}|u:${BUYER}|c:${COUPON}`;

/** What the server itself says is on the collection, rather than what a test believes. */
const listIndexes = async (): Promise<any[]> => {
  const answer: any = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
  return answer?.cursor?.firstBatch ?? [];
};

const dropCollections = async () => {
  for (const collection of [COLLECTION, ARCHIVE]) {
    try {
      await prisma.$runCommandRaw({ drop: collection });
    } catch {
      // It was not there: the state this spec wants anyway.
    }
  }
};

/**
 * A write error is not a throw here: `insert` answers with `writeErrors` in the reply, so a case
 * that only watched for an exception would read a refused insert as one that landed.
 */
const insert = async (doc: Record<string, unknown>): Promise<{ ok: boolean; code?: number; why?: string }> => {
  const reply: any = await prisma.$runCommandRaw({
    insert: COLLECTION,
    documents: [{ couponId: { $oid: COUPON }, userId: { $oid: BUYER }, ...doc }],
  });
  const refused = (reply?.writeErrors ?? [])[0];
  if (!refused) return { ok: true };
  return { ok: false, code: Number(refused.code), why: String(refused.errmsg ?? "") };
};

/** A row written the way the application writes one, so its `createdAt` is a real date. */
const writeRedemption = (dedupeKey: string | null, createdAt: Date, userId = BUYER) =>
  prisma.coupon_redemptions.create({
    data: { couponId: COUPON, userId, orderId: dedupeKey ? ORDER : null, dedupeKey, createdAt },
  });

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({ ensureCouponRedemptionIndex } = require("../../apps/order-service/src/utils/coupon-redemption-index"));

  // A leftover index from an interrupted run would make the first case pass for the wrong
  // reason, so the collection starts empty.
  await dropCollections();
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("the coupon redemption key, against a real server", () => {
  it("builds the key on an empty collection and the server refuses a second row for one use", async () => {
    const built = await ensureCouponRedemptionIndex(prisma);

    expect(built).toEqual({ state: "created", name: INDEX, groups: 0, removed: 0 });
    const created = (await listIndexes()).find((index: any) => index.name === INDEX);
    expect(created.key).toEqual({ dedupeKey: 1 });
    expect(created.unique).toBe(true);
    // The predicate as the server stores it. This read is the one `$type` cannot survive:
    // Prisma throws "Unknown tagged value" parsing that reply, which is why the filter is
    // `$gt: ""` - the same set of rows, in a shape the client can read back.
    expect(created.partialFilterExpression).toEqual({ dedupeKey: { $gt: "" } });

    expect(await insert({ orderId: { $oid: ORDER }, dedupeKey: key() })).toEqual({ ok: true });
    const second = await insert({ orderId: { $oid: ORDER }, dedupeKey: key() });
    expect(second.ok).toBe(false);
    expect(second.code).toBe(11000);
    expect(second.why).toContain("dedupeKey");
  });

  it("reports the refusal to the client as P2002 on coupon_redemptions, which the write path retries on", async () => {
    // The shape completeOrders' isRedemptionDuplicate reads, measured rather than assumed: the
    // message carries neither E11000 nor dedupeKey, so a check written against the message alone
    // would never fire.
    const failure = await writeRedemption(key(), new Date()).catch((error: any) => error);
    expect(failure.code).toBe("P2002");
    expect(failure.meta).toMatchObject({ modelName: "coupon_redemptions", target: INDEX });
  });

  it("refuses the duplicate inside a transaction too, and rolls the transaction back", async () => {
    const before = await prisma.coupon_redemptions.count();
    const failure = await prisma
      .$transaction(async (tx: any) => {
        await tx.coupon_redemptions.create({
          data: { couponId: COUPON, userId: BUYER, orderId: ORDER, dedupeKey: key() },
        });
      })
      .catch((error: any) => error);

    expect(failure.code).toBe("P2002");
    // Nothing this transaction wrote survives, which is what makes the retry start again from
    // the order still waiting for payment.
    expect(await prisma.coupon_redemptions.count()).toBe(before);
  });

  it("keeps rows that carry no key out of the guard, so a legacy row cannot block a write", async () => {
    // Two orderless redemptions with no key: the state every row written before the column
    // existed is in. A unique index over the whole collection would refuse the second one.
    expect(await insert({ dedupeKey: null })).toEqual({ ok: true });
    expect(await insert({ dedupeKey: null })).toEqual({ ok: true });
    expect(await insert({})).toEqual({ ok: true });
    expect(await insert({ dedupeKey: "" })).toEqual({ ok: true });
  });

  it("collapses what is already there, keeping the oldest row and archiving the rest", async () => {
    await prisma.$runCommandRaw({ dropIndexes: COLLECTION, index: INDEX });
    await prisma.coupon_redemptions.deleteMany({ where: { dedupeKey: { in: [key(), key(oid(7))] } } });
    const oldest = await writeRedemption(key(), new Date("2026-01-01T00:00:00.000Z"));
    const newer = await writeRedemption(key(), new Date("2026-01-02T00:00:00.000Z"));
    const newest = await writeRedemption(key(), new Date("2026-01-03T00:00:00.000Z"));

    const collapsed = await ensureCouponRedemptionIndex(prisma);

    expect(collapsed).toEqual({ state: "created", name: INDEX, groups: 1, removed: 2 });
    const rows = await prisma.coupon_redemptions.findMany({ where: { dedupeKey: key() } });
    expect(rows.map((row: any) => row.id)).toEqual([oldest.id]);
    // Each removed row is on record with the row that replaced it, so a person can put one back.
    const archived = await prisma.$runCommandRaw({
      find: ARCHIVE,
      filter: { dedupeKey: key() },
    });
    const records = archived?.cursor?.firstBatch ?? [];
    expect(records).toHaveLength(2);
    const recordIds = records.map((record: any) => String(record._id?.$oid ?? record._id));
    expect(recordIds.sort()).toEqual([newer.id, newest.id].sort());
    for (const record of records) {
      expect(String(record.keptId?.$oid ?? record.keptId)).toBe(oldest.id);
      // Stored as a date, not as the ISO string Prisma writes when a JS Date goes through a raw
      // command: a row whose createdAt is a string is a row Prisma cannot read back, so the
      // record would not be the copy it claims to be.
      expect(typeof record.createdAt).toBe("object");
      expect(record.createdAt).toHaveProperty("$date");
      expect(record.removedAt).toHaveProperty("$date");
    }
    // And the guard is now real for that key: the row just removed cannot come back.
    expect((await insert({ orderId: { $oid: ORDER }, dedupeKey: key() })).code).toBe(11000);
  });

  it("does nothing at all the second time it runs", async () => {
    const before = await prisma.coupon_redemptions.count();
    const archivedBefore = await prisma.$runCommandRaw({ find: ARCHIVE, filter: {} });

    const again = await ensureCouponRedemptionIndex(prisma);

    expect(again).toEqual({ state: "present", name: INDEX, groups: 0, removed: 0 });
    expect(await prisma.coupon_redemptions.count()).toBe(before);
    const archivedAfter = await prisma.$runCommandRaw({ find: ARCHIVE, filter: {} });
    expect(archivedAfter?.cursor?.firstBatch?.length ?? 0).toBe(
      archivedBefore?.cursor?.firstBatch?.length ?? 0,
    );
  });
});
