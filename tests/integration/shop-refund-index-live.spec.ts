/**
 * The reserved-refund index assertion, against a real server.
 *
 * The unit spec drives a fake client and a fake answers the shape the test wrote. What
 * decides this assertion is what the server returns for `listIndexes`: the key as a document,
 * `partialFilterExpression` present only on a partial index, and a pushed database naming the
 * index differently from a hand-written `createIndex`. This drives the real client.
 *
 * Its own database: proving the refusal means dropping an index, and dropping one another
 * spec is relying on, in the database it runs against, would be this file breaking that one.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
const { assertTestDatabase } = require("../support/test-database");
const url = process.env.MONGO_TEST_URL ?? "";

const isolatedUrl = (() => {
  const parsed = new URL(url);
  parsed.pathname = "/bingo_test_shop_refund_index";
  return parsed.toString();
})();

const COLLECTION = "orders";
const INDEX = "orders_shopId_refundStatus_idx";
const PAIR = { shopId: 1, refundStatus: 1 };

let prisma: any;
let assertShopRefundIndex: any;

const listIndexes = async (): Promise<any[]> => {
  const answer: any = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
  return answer?.cursor?.firstBatch ?? [];
};

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/shop-refund-index-live.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({ assertShopRefundIndex } = require("../../apps/order-service/src/utils/shop-refund-index"));

  try {
    await prisma.$runCommandRaw({ drop: COLLECTION });
  } catch {
    // It was not there, which is the state this spec wants.
  }
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("the reserved-refund index assertion, against a real server", () => {
  it("names the index a push creates, reading the server's own answer", async () => {
    await prisma.$runCommandRaw({ createIndexes: COLLECTION, indexes: [{ key: PAIR, name: INDEX }] });

    const answer = await listIndexes();
    console.log(`orders indexes: ${JSON.stringify(answer)}`);
    expect(answer).toEqual(expect.arrayContaining([expect.objectContaining({ name: INDEX })]));
    expect(answer.find((index: any) => index.name === INDEX).key).toEqual(PAIR);

    await expect(assertShopRefundIndex(prisma)).resolves.toBe(INDEX);
  });

  it("refuses to start once the index is dropped", async () => {
    await prisma.$runCommandRaw({ dropIndexes: COLLECTION, index: INDEX });

    const answer = await listIndexes();
    console.log(`orders indexes after the drop: ${JSON.stringify(answer)}`);
    expect(answer.some((index: any) => index.name === INDEX)).toBe(false);

    await expect(assertShopRefundIndex(prisma)).rejects.toThrow(
      /orders has no index on \(shopId, refundStatus\) - found _id_/,
    );
  });

  it("refuses a partial index on the same two fields", async () => {
    await prisma.$runCommandRaw({
      createIndexes: COLLECTION,
      indexes: [
        {
          key: PAIR,
          name: "orders_pair_partial",
          partialFilterExpression: { refundStatus: { $exists: true } },
        },
      ],
    });

    const answer = await listIndexes();
    console.log(`orders indexes with a partial one: ${JSON.stringify(answer)}`);

    await expect(assertShopRefundIndex(prisma)).rejects.toThrow(
      /no index on \(shopId, refundStatus\) - found _id_, orders_pair_partial/,
    );
  });
});
