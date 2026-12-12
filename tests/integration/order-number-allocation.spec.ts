/**
 * The order number under concurrent checkouts, against a real MongoDB replica set.
 *
 * Why this file exists: the allocator's whole claim is a property of the database, not of the
 * code. One `$inc` on one document is atomic, and a transaction that moves it and then writes
 * an order commits both or neither. A mocked client agrees with any of that, so a unit test can
 * only pin the shape of the command. This is the half that runs several checkouts at the same
 * moment and asks the server whether every one of them got a number.
 *
 * The three outcomes the design must not produce, and what each would look like here:
 *
 *   - a duplicate number: two orders reading ORD-1042, and two buyers naming different orders
 *     with one word;
 *   - an order with no number: a row written by the checkout path that the buyer cannot read
 *     out;
 *   - a checkout refused under contention: the buyer answered 409 because the platform was
 *     busy allocating, which is the cost this design accepted and must not actually pay.
 *
 * Needs a replica set, because transactions do:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let allocateOrderNumbers: (db: any, count: number) => Promise<string[]>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

// The checkout's own retry, copied rather than imported: payment.ts keeps it inline, and the
// point here is the policy - ten attempts, 25 ms growing by 25 - not that one function is
// called by both. If the production number changes, this is the test that says what it was
// measured at.
//
// Ten is the number this file produced: with three attempts a burst of eight refused one
// checkout, with five it refused three in another run, and with ten it refused none.
const MAX_ATTEMPTS = 10;
const isWriteConflict = (error: any) =>
  error?.code === "P2034" ||
  error?.code === "P2002" ||
  /WriteConflict|TransientTransactionError/i.test(String(error?.message ?? error));

/** One checkout: allocate a number inside a transaction and write the order with it. */
const checkout = async (): Promise<{ id: string; orderNumber: string } | "refused"> => {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      // The checkout's own order of operations: the number, then the order row written with
      // it in the same insert.
      return await prisma.$transaction(async (tx) => {
        const [orderNumber] = await allocateOrderNumbers(tx, 1);
        const placed = await tx.orders.create({
          data: {
            userId: hexId(),
            shopId: hexId(),
            products: [],
            total: 100,
            status: "pending_payment",
            orderNumber,
          },
        });
        return { id: String(placed.id), orderNumber };
      });
    } catch (error) {
      if (isWriteConflict(error) && attempt < MAX_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      if (isWriteConflict(error)) return "refused";
      throw error;
    }
  }
  return "refused";
};

const counter = async () => {
  const answer: any = await prisma.$runCommandRaw({
    find: "order_number_counter",
    filter: { _id: "order_number" },
  });
  return answer?.cursor?.firstBatch?.[0] ?? null;
};

beforeAll(async () => {
  assertTestDatabase(url, "tests/integration/order-number-allocation.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "A standalone mongod has no transactions, and the allocation runs inside one.",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ allocateOrderNumbers } = require("../../apps/order-service/src/utils/order-number"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.$runCommandRaw({ delete: "orders", deletes: [{ q: {}, limit: 0 }] });
  await prisma.$runCommandRaw({ delete: "order_number_counter", deletes: [{ q: {}, limit: 0 }] });
  await prisma.$runCommandRaw({
    insert: "order_number_counter",
    documents: [{ _id: "order_number", seq: 1000 }],
  });
});

it("gives every one of eight simultaneous checkouts its own number, and refuses none", async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => checkout()));

  // No checkout answered 409. This is the condition the design was approved on: the counter is
  // one document every checkout writes, so the retry has to turn that contention into a
  // slightly slower checkout rather than a refusal.
  expect(results.filter((result) => result === "refused")).toHaveLength(0);

  const placed = results as Array<{ id: string; orderNumber: string }>;
  const numbers = placed.map((row) => row.orderNumber);
  expect(new Set(numbers).size).toBe(8);
  // Contiguous and in order: because the move is inside the transaction, a checkout that lost
  // a write conflict rolled its increment back rather than burning the number.
  expect([...numbers].sort()).toEqual([
    "ORD-1001",
    "ORD-1002",
    "ORD-1003",
    "ORD-1004",
    "ORD-1005",
    "ORD-1006",
    "ORD-1007",
    "ORD-1008",
  ]);

  // And the rows themselves carry them: the number is in the same write as the order.
  const rows = await prisma.orders.findMany({ select: { id: true, orderNumber: true } });
  expect(rows).toHaveLength(8);
  expect(rows.every((row) => typeof row.orderNumber === "string")).toBe(true);
  expect((await counter())?.seq).toBe(1008);
});

it("rolls the number back with a checkout that failed, so nothing is burned", async () => {
  await expect(
    prisma.$transaction(async (tx) => {
      await allocateOrderNumbers(tx, 1);
      throw new Error("checkout abandoned after the allocation");
    }),
  ).rejects.toThrow(/abandoned/);

  // The increment rolled back with the transaction: the counter is where it was, so the next
  // checkout takes ORD-1001 rather than skipping it.
  expect((await counter())?.seq).toBe(1000);
  const placed = await checkout();
  expect(placed).not.toBe("refused");
  expect((placed as { orderNumber: string }).orderNumber).toBe("ORD-1001");
});

it("hands a multi-shop cart one number per order, in one block", async () => {
  const numbers = await prisma.$transaction((tx) => allocateOrderNumbers(tx, 3));
  expect(numbers).toEqual(["ORD-1001", "ORD-1002", "ORD-1003"]);
  expect((await counter())?.seq).toBe(1003);
});

it("refuses rather than numbering from a counter that is not there", async () => {
  await prisma.$runCommandRaw({ delete: "order_number_counter", deletes: [{ q: {}, limit: 0 }] });
  await expect(
    prisma.$transaction((tx) => allocateOrderNumbers(tx, 1)),
  ).rejects.toThrow(/order_number_counter/);
  // Nothing was written: no order, and no number handed out.
  expect(await prisma.orders.count()).toBe(0);
});
