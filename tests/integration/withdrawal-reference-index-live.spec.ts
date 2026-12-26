/**
 * The reference index assertion, against a real server.
 *
 * The unit spec drives a fake client, and a fake returns the shape the test wrote. What
 * decides whether the assertion works is what the server answers: `listIndexes` returns the
 * key as a document, `partialFilterExpression` only on an index that carries one, and a
 * hand-written `createIndex` names its index differently from a pushed one. This drives the
 * real client against a real replica set and reads the answer back.
 *
 * The middle cases are why the filter exists, and they can only be shown here. With the
 * scripted index in place, two unpaid requests of one shop both land and two paid requests
 * carrying one rail id do not. Without the filter, the same plain unique index cannot even be
 * built over those two unpaid rows: MongoDB counts a missing field as null, so it refuses the
 * build on `{ shopId, payoutReference: null }`.
 *
 * It uses its own database. Proving the refusal means dropping the index, and dropping an
 * index another spec relies on, in the database it is running against, would be this file
 * breaking that one.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
const { assertTestDatabase } = require("../support/test-database");
const url = process.env.MONGO_TEST_URL ?? "";

const isolatedUrl = (() => {
  const parsed = new URL(url);
  parsed.pathname = "/bingo_test_reference_index";
  return parsed.toString();
})();

const COLLECTION = "withdrawal_requests";
// Read from the module under test rather than retyped: this spec's claim is that it drives the
// index production creates, and a copy of the name keeps passing against a name nothing creates.
// Assigned in `beforeAll` from the same require that loads the module, because that require has to
// come after the test database URL is set.
let INDEX: string;
const PLAIN = "withdrawal_requests_shopId_payoutReference_key";
const KEY = { shopId: 1, payoutReference: 1 };
const FILTER = { payoutReference: { $gt: "" } };

let prisma: any;
let assertWithdrawalReferenceIndex: any;

/** What the server itself says is on the collection, rather than what a test believes. */
const listIndexes = async (): Promise<any[]> => {
  const answer: any = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
  return answer?.cursor?.firstBatch ?? [];
};

const createIndex = async (index: Record<string, unknown>) => {
  await prisma.$runCommandRaw({ createIndexes: COLLECTION, indexes: [index] });
};

/**
 * A write error is not a throw here: `insert` answers with `writeErrors` in the reply, so a
 * case that only watched for an exception would read a refused insert as one that landed.
 */
const insert = async (doc: Record<string, unknown>): Promise<{ ok: boolean; code?: number; why?: string }> => {
  const reply: any = await prisma.$runCommandRaw({
    insert: COLLECTION,
    documents: [{ shopId: "shop_1", status: "approved", amountMinor: 50_000, ...doc }],
  });
  const refused = (reply?.writeErrors ?? [])[0];
  if (!refused) return { ok: true };
  return { ok: false, code: Number(refused.code), why: String(refused.errmsg ?? "") };
};

const dropCollection = async () => {
  try {
    await prisma.$runCommandRaw({ drop: COLLECTION });
  } catch {
    // It was not there: the state this spec wants anyway.
  }
};

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/withdrawal-reference-index-live.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({
    assertWithdrawalReferenceIndex,
    WITHDRAWAL_REFERENCE_INDEX: INDEX,
  } = require("../../apps/order-service/src/utils/withdrawal-reference-index"));

  // A leftover index from an interrupted run would make the first case pass for the wrong
  // reason, so the collection starts empty.
  await dropCollection();
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("the reference index assertion, against a real server", () => {
  it("names the index the deploy script creates, reading the server's own answer", async () => {
    await createIndex({ key: KEY, name: INDEX, unique: true, partialFilterExpression: FILTER });

    const answer = await listIndexes();
    console.log(`withdrawal_requests indexes: ${JSON.stringify(answer)}`);
    const created = answer.find((index: any) => index.name === INDEX);
    expect(created.key).toEqual(KEY);
    expect(created.unique).toBe(true);
    expect(created.partialFilterExpression).toEqual(FILTER);

    await expect(assertWithdrawalReferenceIndex(prisma)).resolves.toBe(INDEX);
  });

  it("keeps the unpaid rows out of the key, and refuses one rail id on two paid rows", async () => {
    // Two requests of one shop, neither paid, in the three shapes an unpaid row takes: no
    // field at all, an explicit null, and an empty reference the pay decision refuses. The
    // index must not see any of them, and a plain unique index would collide on each pair.
    expect(await insert({})).toEqual({ ok: true });
    expect(await insert({})).toEqual({ ok: true });
    expect(await insert({ payoutReference: null })).toEqual({ ok: true });
    expect(await insert({ payoutReference: null })).toEqual({ ok: true });
    expect(await insert({ payoutReference: "" })).toEqual({ ok: true });
    expect(await insert({ payoutReference: "" })).toEqual({ ok: true });

    // The same rail reference twice on one shop is what the guard exists for.
    expect(await insert({ status: "paid", payoutReference: "PMB-1" })).toEqual({ ok: true });
    const second = await insert({ status: "paid", payoutReference: "PMB-1" });
    expect(second.ok).toBe(false);
    expect(second.code).toBe(11000);

    // Another shop may use the same rail id: the key is per shop, and a global key would
    // refuse a legitimate payout to a different seller.
    const otherShop: any = await prisma.$runCommandRaw({
      insert: COLLECTION,
      documents: [
        { shopId: "shop_2", status: "paid", amountMinor: 50_000, payoutReference: "PMB-1" },
      ],
    });
    expect((otherShop?.writeErrors ?? []).length).toBe(0);
  });

  it("cannot build the plain unique index a @@unique on the pair would create", async () => {
    // The rows from the case above are still there: two unpaid requests of one shop. A plain
    // unique index on the pair has to give them both a key of `{ shopId, null }`, and the
    // server refuses to build it rather than allow one unpaid request per shop.
    await expect(createIndex({ key: KEY, name: PLAIN, unique: true })).rejects.toThrow(
      /11000|duplicate key/i,
    );
    expect((await listIndexes()).some((index: any) => index.name === PLAIN)).toBe(false);
  });

  it("refuses the plain unique index when it is on the collection", async () => {
    // On a collection with nothing to collide, the index builds and the assertion has to
    // refuse it by name: this is the shape that reads like the guard and is not one.
    await prisma.$runCommandRaw({ dropIndexes: COLLECTION, index: INDEX });
    await dropCollection();
    await createIndex({ key: KEY, name: PLAIN, unique: true });

    await expect(assertWithdrawalReferenceIndex(prisma)).rejects.toThrow(
      new RegExp(`no partial unique index on \\(shopId, payoutReference\\) over the rows that carry a reference - found _id_, ${PLAIN}`),
    );

    // Dropping it leaves a collection that carries only `_id_`: the shape a database has
    // when the deploy ran the push and never ran the script.
    await prisma.$runCommandRaw({ dropIndexes: COLLECTION, index: PLAIN });
    await expect(assertWithdrawalReferenceIndex(prisma)).rejects.toThrow(
      /no partial unique index on \(shopId, payoutReference\)/,
    );
  });

  it("cannot read a collection carrying a $type filter, which is why the script does not use one", async () => {
    // The plainer spelling of the same set of rows, and the reason the filter is `$gt: ""`:
    // Prisma reads a `$`-prefixed key in a raw reply as a tagged value, so listing the
    // indexes throws before any matcher can look at them. Measured, not assumed.
    await dropCollection();
    await createIndex({
      key: KEY,
      name: "withdrawal_requests_typed_filter",
      unique: true,
      partialFilterExpression: { payoutReference: { $type: "string" } },
    });

    await expect(listIndexes()).rejects.toThrow(/Unknown tagged value/i);
    await expect(assertWithdrawalReferenceIndex(prisma)).rejects.toThrow(
      /withdrawal_requests cannot be listed/,
    );

    await dropCollection();
  });
});
