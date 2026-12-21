/**
 * The recovery pipeline, run against a real server.
 *
 * The unit cases answer a mocked aggregate, so they agreed with a pipeline that could not work:
 * the first `$project` replaced `orderNumber` with `label`, the next stage matched a regex against
 * `$orderNumber`, and on a real collection that field is gone - every row read as unreadable. A
 * mock cannot fail that way, which is why this file seeds rows and asks the server.
 *
 * It starts its own single-node replica set through mongodb-memory-server. The replica set is
 * required, not incidental: the aggregation alone would run on a standalone, but the counter
 * cases below write through Prisma, and Prisma opens a transaction for `create` and `updateMany`
 * on MongoDB even when the write is one document.
 */
import { MongoMemoryReplSet } from "mongodb-memory-server";

// The shared guard every integration suite gets reads this before any hook runs; the real
// server's URL replaces it in beforeAll, before the client is loaded.
process.env.DATABASE_URL = process.env.DATABASE_URL ?? "mongodb://127.0.0.1:1/bingo_test";

let mongod: MongoMemoryReplSet | undefined;
let prisma: any;
let readHighWater: (client: any) => Promise<{ highest: number | null; unreadable: number; unreadableSample: string | null }>;

beforeAll(async () => {
  // A single-node replica set: Prisma opens a transaction for `create` and `updateMany` on
  // MongoDB even when the write is one document, and the raise below is a real Prisma write.
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.DATABASE_URL = mongod.getUri("bingo_test");
  // The shared guard every integration suite gets runs before this one's own hooks, so it saw the
  // placeholder above. Now that the real server is up, the URL it names is checked the way the
  // guard wants - a database whose name carries the marker - before anything is cleared.
  const { assertTestDatabase } = require("../support/test-database");
  assertTestDatabase(process.env.DATABASE_URL, "tests/integration/order-number-recovery-pipeline.spec.ts");
  prisma = require("@packages/libs/prisma").default;
  ({ readHighWater } = require("../../apps/order-service/src/utils/order-number-index"));
}, 180000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  await prisma.$runCommandRaw({ delete: "orders", deletes: [{ q: {}, limit: 0 }] });
});

const seed = async (rows: any[]) => {
  if (rows.length === 0) return;
  // Every seeded row is an order that starts at position 0: `stateVersion` is a required `Int
  // @default(0)`, and a raw insert writes what it is given, default or not.
  await prisma.$runCommandRaw({ insert: "orders", documents: rows.map((row) => ({ stateVersion: 0, ...row })) });
};

it("reads the highest number numerically, and counts only what it cannot read", async () => {
  // The boundary the label cannot answer: ORD-9999 sorts above ORD-10000 as a string.
  await seed([
    { orderNumber: "ORD-9999" },
    { orderNumber: "ORD-10000" },
    { orderNumber: "ORD-10001-extra" },
    { orderNumber: "ORD-0001" },
    { orderNumber: "ORD-5" },
    { orderNumber: null },
    { orderNumber: "" },
  ]);

  const high = await readHighWater(prisma);

  // 10000, not 9999 and not 10001: the canonical maximum, numerically.
  expect(high.highest).toBe(10000);
  // Three labels this platform did not write: the suffixed one, the zero-padded one and the one
  // below the start of the sequence. Null and the empty string never reach the group - the match
  // excludes everything that is not above an empty string - which is right: neither carries a
  // number at all, so neither is a label to distrust.
  expect(high.unreadable).toBe(3);
  expect(typeof high.unreadableSample).toBe("string");
});

it("reads a canonical database as clean", async () => {
  await seed([{ orderNumber: "ORD-1001" }, { orderNumber: "ORD-1002" }]);
  await expect(readHighWater(prisma)).resolves.toEqual({
    highest: 1002,
    unreadable: 0,
    unreadableSample: null,
  });
});

it("takes no maximum from a label below the start of the sequence", async () => {
  // ORD-5 converts to 5 and ORD-0001 to 1. Without the in-range guard the highest number on this
  // database would be 5 - a number this platform never wrote - and the counter would be seeded
  // over it.
  await seed([{ orderNumber: "ORD-5" }, { orderNumber: "ORD-0001" }, { orderNumber: null }]);
  await expect(readHighWater(prisma)).resolves.toMatchObject({ highest: null, unreadable: 2 });
});

it("refuses to seed over a database whose only labels are malformed", async () => {
  // The absent-counter path: it must refuse and name a malformed label, not a canonical one.
  await seed([{ orderNumber: "ORD-1001" }, { orderNumber: "ORD-10001-extra" }]);
  const { assertOrderNumberIndex } = require("../../apps/order-service/src/utils/order-number-index");
  await prisma.$runCommandRaw({
    createIndexes: "orders",
    indexes: [
      {
        name: "orders_one_number_per_order",
        key: { orderNumber: 1 },
        unique: true,
        partialFilterExpression: { orderNumber: { $gt: "" } },
      },
    ],
  });
  const client = {
    $runCommandRaw: (command: any) => prisma.$runCommandRaw(command),
    order_number_counter: {
      findUnique: async () => null,
      upsert: async () => ({}),
      updateMany: async () => ({ count: 0 }),
    },
  };
  await expect(assertOrderNumberIndex(client)).rejects.toThrow(/ORD-10001-extra/);
  expect(await prisma.order_number_counter.findFirst()).toBeNull();
});

it("raises a counter that is behind the canonical data", async () => {
  await seed([{ orderNumber: "ORD-9999" }, { orderNumber: "ORD-10000" }]);
  const { assertOrderNumberIndex } = require("../../apps/order-service/src/utils/order-number-index");
  await prisma.$runCommandRaw({
    createIndexes: "orders",
    indexes: [
      {
        name: "orders_one_number_per_order",
        key: { orderNumber: 1 },
        unique: true,
        partialFilterExpression: { orderNumber: { $gt: "" } },
      },
    ],
  });
  // Raw, because this is a fixture write and the collection is not a Prisma model the suite
  // otherwise touches; the counter cases below go through Prisma against the replica set.
  await prisma.$runCommandRaw({
    insert: "order_number_counter",
    documents: [{ _id: "order_number", seq: 1000 }],
  });

  const client = {
    $runCommandRaw: (command: any) => prisma.$runCommandRaw(command),
    order_number_counter: {
      findUnique: () => prisma.order_number_counter.findUnique({ where: { id: "order_number" } }),
      upsert: (args: any) => prisma.order_number_counter.upsert(args),
      updateMany: (args: any) => prisma.order_number_counter.updateMany(args),
    },
  };
  await assertOrderNumberIndex(client);
  const after = await prisma.order_number_counter.findUnique({ where: { id: "order_number" } });
  expect(after?.seq).toBe(10000);
});

it("answers no high-water when no order carries a number", async () => {
  await seed([{ orderNumber: null }, {}]);
  await expect(readHighWater(prisma)).resolves.toEqual({
    highest: null,
    unreadable: 0,
    unreadableSample: null,
  });
});
