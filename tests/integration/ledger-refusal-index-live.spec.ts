/**
 * The refusal index assertion, against a real server.
 *
 * The unit spec drives a fake client, and a fake returns the shape the test wrote: an index
 * document the assertion was written against. What decides whether the assertion works is
 * what the server answers - `listIndexes` returns the key as a document, `unique` only on a
 * unique index, and a pushed database names its index differently from a hand-written
 * `createIndex`. This drives the real client against a real replica set and reads the answer
 * back, so "the guard is in place" is a fact about a database rather than about a mock.
 *
 * It uses its own database. Proving the refusal means dropping the index, and dropping an
 * index another spec is relying on, in the database it is running against, would be this
 * file breaking that one.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
const { assertTestDatabase } = require("../support/test-database");
const url = process.env.MONGO_TEST_URL ?? "";

const isolatedUrl = (() => {
  const parsed = new URL(url);
  parsed.pathname = "/bingo_test_refusal_index";
  return parsed.toString();
})();

const COLLECTION = "ledger_refusals";
const INDEX = "ledger_refusals_orderId_movementKey_reason_key";
const TRIPLE = { orderId: 1, movementKey: 1, reason: 1 };

let prisma: any;
let assertLedgerRefusalIndex: any;

/** What the server itself says is on the collection, rather than what a test believes. */
const listIndexes = async (): Promise<any[]> => {
  const answer: any = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
  return answer?.cursor?.firstBatch ?? [];
};

const createIndex = async (index: Record<string, unknown>) => {
  await prisma.$runCommandRaw({ createIndexes: COLLECTION, indexes: [index] });
};

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/ledger-refusal-index-live.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({ assertLedgerRefusalIndex } = require("../../apps/order-service/src/utils/withdrawal-index"));

  // A leftover index from an interrupted run would make the first case pass for the wrong
  // reason, so the collection starts empty.
  try {
    await prisma.$runCommandRaw({ drop: COLLECTION });
  } catch {
    // It was not there: the state this spec wants anyway.
  }
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("the refusal index assertion, against a real server", () => {
  it("names the index a push creates, reading the server's own answer", async () => {
    await createIndex({ key: TRIPLE, name: INDEX, unique: true });

    const answer = await listIndexes();
    console.log(`ledger_refusals indexes: ${JSON.stringify(answer)}`);
    expect(answer).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: INDEX, unique: true })]),
    );
    const created = answer.find((index: any) => index.name === INDEX);
    expect(created.key).toEqual(TRIPLE);

    await expect(assertLedgerRefusalIndex(prisma)).resolves.toBe(INDEX);
  });

  it("refuses to start once the unique index is dropped", async () => {
    await prisma.$runCommandRaw({ dropIndexes: COLLECTION, index: INDEX });

    const answer = await listIndexes();
    console.log(`ledger_refusals indexes after the drop: ${JSON.stringify(answer)}`);
    expect(answer.some((index: any) => index.name === INDEX)).toBe(false);

    await expect(assertLedgerRefusalIndex(prisma)).rejects.toThrow(
      new RegExp(
        `ledger_refusals has no unique index on \\(orderId, movementKey, reason\\) - found _id_`,
      ),
    );
  });

  it("refuses a partial unique index, read back from the server's own answer", async () => {
    // The shape only a hand creates, so it comes from a real createIndexes command and the
    // refusal is made against the document listIndexes actually returns - not a fixture.
    await createIndex({
      key: TRIPLE,
      name: "ledger_refusals_triple_partial",
      unique: true,
      partialFilterExpression: { reason: { $exists: true } },
    });

    await expect(assertLedgerRefusalIndex(prisma)).rejects.toThrow(
      /no unique index on \(orderId, movementKey, reason\) - found _id_, ledger_refusals_triple_partial/,
    );

    // Removed before the next case: this spec builds its state case by case, so a leftover
    // index here would turn the next case's own message into a list of two names.
    await prisma.$runCommandRaw({ dropIndexes: COLLECTION, index: "ledger_refusals_triple_partial" });
  });

  it("does not accept the same three fields without unique", async () => {
    await createIndex({ key: TRIPLE, name: "ledger_refusals_triple_plain" });

    await expect(assertLedgerRefusalIndex(prisma)).rejects.toThrow(
      /no unique index on \(orderId, movementKey, reason\) - found _id_, ledger_refusals_triple_plain/,
    );
  });
});
