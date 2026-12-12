/**
 * The one-open-case-per-order index, against a real server.
 *
 * The unit suite proves the route's behaviour when the create is refused, and it cannot
 * prove the refusal itself: openCase claims the order's frozen mark in the same
 * transaction, and that claim serialises two opens inside one process. What covers two
 * processes is the index - order_cases_one_open_per_order, unique on orderId, partial on
 * the two open statuses - and a unique index is provable without a race: two inserts, one
 * order, and the second is refused with E11000. That is what this file measures.
 *
 * Needs a replica set (the integration config's floor refuses a skipped case rather than
 * letting it pass quietly):
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 *
 * Its own database: it drops the collection it writes to.
 */
const { assertTestDatabase } = require("../support/test-database");
const url = process.env.MONGO_TEST_URL ?? "";
const hasReplicaSet = /replicaSet|mongodb\+srv/.test(url);

const isolatedUrl = (() => {
  if (!hasReplicaSet) return "";
  const parsed = new URL(url);
  parsed.pathname = "/bingo_test_open_case_index";
  return parsed.toString();
})();

const INDEX = "order_cases_one_open_per_order";
// order_cases.orderId is an ObjectId in the schema, so the ids are 24 hex characters even
// though a raw insert would accept anything.
const orderA = "64b7f0f0f0f0f0f0f0f0a001";
const orderB = "64b7f0f0f0f0f0f0f0f0b001";
const orderC = "64b7f0f0f0f0f0f0f0f0c001";
const COLLECTION = "order_cases";

let prisma: any;

const indexNames = async (): Promise<string[]> => {
  try {
    const answer: any = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
    return (answer?.cursor?.firstBatch ?? []).map((index: any) => String(index?.name ?? ""));
  } catch (error) {
    // A collection that has never been written has no indexes to list, which is the
    // state a fresh database starts in - the same case scripts/create-open-case-index.mjs
    // answers this way.
    if (String((error as any)?.message ?? error).includes("NamespaceNotFound")) return [];
    throw error;
  }
};

const createTheIndex = () =>
  prisma.$runCommandRaw({
    createIndexes: COLLECTION,
    indexes: [
      {
        key: { orderId: 1 },
        name: INDEX,
        unique: true,
        partialFilterExpression: { status: { $in: ["open", "awaiting_seller"] } },
      },
    ],
  });

// A raw insert does not throw when the server refuses it: the reply carries n:0 and a
// writeErrors array, with ok:1 either way (measured on a replica set - the same two
// inserts through the driver's insertOne do throw). So the refusal is read out of the
// reply, and every case here also asserts the count, because the count is the fact that
// survives whatever shape the reply takes.
const insertCase = (fields: Record<string, any>) =>
  prisma.$runCommandRaw({ insert: COLLECTION, documents: [fields] });

const duplicateKeyOf = async (fields: Record<string, any>): Promise<number | null> => {
  const reply: any = await insertCase(fields);
  const writeErrors = reply?.writeErrors ?? [];
  return writeErrors.length > 0 ? Number(writeErrors[0]?.code) : null;
};

const countCases = async (): Promise<number> => {
  const reply: any = await prisma.$runCommandRaw({ count: COLLECTION });
  return Number(reply?.n ?? -1);
};

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/open-case-index-live.spec.ts");
  if (!hasReplicaSet) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  try {
    await prisma.$runCommandRaw({ drop: COLLECTION });
  } catch {
    // Not there, which is the state this spec wants.
  }
  if (!(await indexNames()).includes(INDEX)) await createTheIndex();
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("the one-open-case-per-order index, against a real server", () => {
  it("refuses a second open case for the same order", async () => {
    const before = await countCases();
    expect(await duplicateKeyOf({ orderId: orderA, status: "open" })).toBeNull();
    expect(await duplicateKeyOf({ orderId: orderA, status: "awaiting_seller" })).toBe(11000);
    // The count is the fact the reply cannot soften: one row, not two.
    expect(await countCases()).toBe(before + 1);
  });

  it("lets a decided case go and a new one open on the same order", async () => {
    // The filter is the two open statuses, so a closed case leaves the index: this is the
    // reopen path, and an index that covered every case would refuse it.
    expect(await duplicateKeyOf({ orderId: orderB, status: "closed" })).toBeNull();
    expect(await duplicateKeyOf({ orderId: orderB, status: "open" })).toBeNull();
  });

  it("refuses the second open case whichever of the two open statuses it carries", async () => {
    // Both open statuses are covered, so neither can be used to slip past the filter.
    expect(await duplicateKeyOf({ orderId: orderC, status: "awaiting_seller" })).toBeNull();
    expect(await duplicateKeyOf({ orderId: orderC, status: "open" })).toBe(11000);
  });
});
