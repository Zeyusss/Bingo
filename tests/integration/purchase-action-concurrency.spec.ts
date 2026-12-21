/**
 * Two purchases for one buyer, at the same moment, against a real MongoDB.
 *
 * Why this file exists: the order service appends a `purchase` entry to the
 * buyer's `userAnalytics.actions` array after the order is committed, and it used
 * to do that by reading the array, appending in memory and writing the whole array
 * back. Two orders for one buyer completing at once both started from the array
 * they read, and the later write dropped the other's entry. Nothing retried it:
 * the call that lost the entry had already reported the order placed.
 *
 * A mocked client cannot show this. The property is that two writers that read the
 * same array cannot both land a write - a property of the database, not of the
 * code - so this drives the real `completeOrders` against a real replica set, the
 * same way the order service does.
 *
 * The assertion that carries the behaviour is the last one: both products in the
 * array. A counter of writes would pass on a tree that wrote twice and still kept
 * one entry.
 *
 * Needs a replica set, because `completeOrders` opens a transaction:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

// Deliberately not falling back to DATABASE_URL: this suite empties the
// collections it uses, and a fallback would point it at whatever database the
// service is configured for.
const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let completeOrders: (
  candidateOrders: any[],
  user: { id: string; name: string; email: string },
  orderUpdate: any,
  paymentMethodLabel: string,
) => Promise<any[]>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const OLD = "2020-01-01T00:00:00Z";

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({
    insert: collection,
    // Prisma types this as InputJsonValue, which does not admit a plain
    // Record<string, unknown> even though the driver takes the document as-is.
    documents: [document as any],
  });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

const insertOrder = async (userId: string, shopId: string, productId: string) => {
  const id = hexId();
  await insert("orders", {
    _id: { $oid: id }, stateVersion: 0,
    shopId: { $oid: shopId },
    userId: { $oid: userId },
    products: [{ $oid: productId }],
    total: 100,
    status: "pending_payment",
    isDeleted: false,
    createdAt: { $date: OLD },
    updatedAt: { $date: OLD },
  });
  return id;
};

const insertProduct = async (shopId: string, stock: number) => {
  const id = hexId();
  await insert("products", {
    _id: { $oid: id },
    title: "test product",
    shopId: { $oid: shopId },
    stock,
    totalSales: 0,
    createdAt: { $date: OLD },
    updatedAt: { $date: OLD },
  });
  return id;
};

// The row the beacon has already written to, so both purchases take the update
// path. The row's `updatedAt` is what the compare-and-swap compares when `actions`
// is absent, and here it is present and empty, so both arms of the guard apply.
const insertAnalyticsRow = async (userId: string) => {
  await insert("userAnalytics", {
    _id: { $oid: hexId() },
    userId: { $oid: userId },
    lastVisited: { $date: OLD },
    lastTrained: { $date: OLD },
    actions: [],
    createdAt: { $date: OLD },
    updatedAt: { $date: OLD },
  });
};

const purchaseProductIds = async (userId: string): Promise<string[]> => {
  const row = (await prisma.userAnalytics.findUnique({
    where: { userId },
    select: { actions: true },
  })) as any;
  const actions = Array.isArray(row?.actions) ? (row.actions as any[]) : [];
  return actions.filter((entry) => entry.action === "purchase").map((entry) => entry.productId);
};

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/purchase-action-concurrency.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "A standalone mongod has no transactions, and completeOrders opens one.",
    );
  }
  // Both are read when their module is loaded, so they are set first and the
  // modules are required here rather than imported at the top of the file.
  process.env.DATABASE_URL = url;
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder";
  prisma = require("@packages/libs/prisma").default as PrismaClient;

  // Deterministic gate: the first writer's write is held until the second
  // writer's read has returned, so the interleave is read, read, write, write -
  // the exact order that loses an entry. Without it the race is whatever the
  // event loop happens to do, and base passes some of the time.
  const libs = require("@packages/libs/prisma");
  const real = prisma as any;
  let releaseWrite: () => void = () => {};
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let reads = 0;
  const held = (fn: (args: any) => Promise<any>) => async (args: any) => {
    await Promise.race([writeGate, new Promise((r) => setTimeout(r, 2000))]);
    return fn(args);
  };
  const delegate = {
    findUnique: async (args: any) => {
      const result = await real.userAnalytics.findUnique(args);
      reads += 1;
      if (reads >= 2) releaseWrite();
      return result;
    },
    update: held((args) => real.userAnalytics.update(args)),
    updateMany: held((args) => real.userAnalytics.updateMany(args)),
    create: held((args) => real.userAnalytics.create(args)),
    findFirst: (args: any) => real.userAnalytics.findFirst(args),
  };
  libs.default = new Proxy(real, {
    get(target: any, prop: string) {
      if (prop === "userAnalytics") return delegate;
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  ({ completeOrders } = require("../../apps/order-service/src/controllers/order/shared"));

  // The unique index `@unique` on userId declares, which `prisma db push` creates
  // on a real deployment. Without it a race to create the same buyer's row leaves
  // two rows and the create path has nothing to collide with.
  await prisma.$runCommandRaw({
    createIndexes: "userAnalytics",
    indexes: [{ key: { userId: 1 }, name: "userId_1", unique: true }],
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  for (const collection of ["userAnalytics", "orders", "products", "productAnalytics", "notifications"]) {
    await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
  }
});

it("keeps both purchases when two orders for one buyer complete at once", async () => {
  const userId = hexId();
  const shopId = hexId();
  const firstProduct = await insertProduct(shopId, 10);
  const secondProduct = await insertProduct(shopId, 10);
  const firstOrder = await insertOrder(userId, shopId, firstProduct);
  const secondOrder = await insertOrder(userId, shopId, secondProduct);
  await insertAnalyticsRow(userId);

  const buyer = { id: userId, name: "buyer", email: "buyer@example.test" };
  const order = (id: string, productId: string) => [
    {
      id,
      shopId,
      sessionId: null,
      items: [{ productId, quantity: 1 }],
    },
  ];

  await Promise.all([
    completeOrders(order(firstOrder, firstProduct), buyer, { status: "paid" }, "cash on delivery"),
    completeOrders(order(secondOrder, secondProduct), buyer, { status: "paid" }, "cash on delivery"),
  ]);

  // The harm this file is about: the later write replaced the array it read, so one
  // of the two purchases is gone and nothing says so.
  expect((await purchaseProductIds(userId)).sort()).toEqual(
    [firstProduct, secondProduct].sort(),
  );
});
