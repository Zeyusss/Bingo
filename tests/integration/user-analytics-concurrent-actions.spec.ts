/**
 * Two events for one buyer, at the same moment, against a real MongoDB.
 *
 * Why this file exists: `updateUserAnalytics` merges a beacon event into the
 * `actions` array on the buyer's `userAnalytics` row, and the merge is a
 * read-modify-write. Two events that read the same array both write their own
 * copy back, and the second write drops the first event's entry. Nothing retries
 * it, so the loss is silent: the buyer's recommendations are built from a history
 * that never had the event.
 *
 * A mocked client cannot show this. The property is that two writers that read
 * the same array cannot both land a write - a property of the database, not of
 * the code - so this runs the real function against a real replica set. The
 * replica set is needed because the Prisma Mongo client uses a transaction for
 * `deleteMany`.
 *
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

// Deliberately not falling back to DATABASE_URL: this suite empties the
// collection it uses, and a fallback would point it at whatever database the
// service is configured for.
const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let updateUserAnalytics: (event: any) => Promise<void>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const view = (userId: string, productId: string, shopId: string) => ({
  userId,
  productId,
  shopId,
  action: "product_view",
});

const read = async (userId: string) => {
  const row = await prisma.userAnalytics.findUnique({
    where: { userId },
    select: { actions: true, lastVisited: true, lastTrained: true, country: true, city: true, device: true },
  });
  return row as any;
};

const readActions = async (userId: string): Promise<any[]> => {
  const row = await read(userId);
  return Array.isArray(row?.actions) ? row.actions : [];
};

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/user-analytics-concurrent-actions.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "A standalone mongod has no transactions, and the Prisma Mongo client uses one for deleteMany.",
    );
  }
  // The client reads the URL when the module is loaded, so this has to be set
  // first, and both modules are required here rather than imported at the top of
  // the file for that reason.
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ updateUserAnalytics } = require("../../apps/kafka-service/src/services/analytics.service"));

  // The unique index `@unique` on userId declares, which `prisma db push` creates
  // on a real deployment. Without it a race to create the same buyer's row leaves
  // two rows and the create path has nothing to collide with, so the case that
  // races a create would pass for the wrong reason.
  await prisma.$runCommandRaw({
    createIndexes: "userAnalytics",
    indexes: [{ key: { userId: 1 }, name: "userId_1", unique: true }],
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.$runCommandRaw({ delete: "userAnalytics", deletes: [{ q: {}, limit: 0 }] });
});

it("keeps both entries when two product views for one buyer overlap", async () => {
  const userId = hexId();
  const first = hexId();
  const second = hexId();

  await Promise.all([
    updateUserAnalytics(view(userId, first, hexId())),
    updateUserAnalytics(view(userId, second, hexId())),
  ]);

  const seen = (await readActions(userId)).map((entry) => entry.productId);
  // The harm this file is about: the later write replaced the array it read, so
  // one of these two events is gone and nothing says so.
  expect(seen.sort()).toEqual([first, second].sort());
});

it("keeps the view and the cart entry when an add and a view overlap", async () => {
  const userId = hexId();
  const viewed = hexId();
  const added = hexId();

  await Promise.all([
    updateUserAnalytics(view(userId, viewed, hexId())),
    updateUserAnalytics({ userId, productId: added, shopId: hexId(), action: "add_to_cart" }),
  ]);

  const entries = await readActions(userId);
  expect(entries.map((entry) => `${entry.action}:${entry.productId}`).sort()).toEqual(
    [`product_view:${viewed}`, `add_to_cart:${added}`].sort(),
  );
});

it("writes one entry for the same add_to_cart arriving twice at once", async () => {
  const userId = hexId();
  const productId = hexId();
  const shopId = hexId();
  const event = { userId, productId, shopId, action: "add_to_cart" };

  await Promise.all([updateUserAnalytics(event), updateUserAnalytics(event)]);

  const entries = (await readActions(userId)).filter((entry) => entry.action === "add_to_cart");
  // Both writers read an array without the entry and both appended it; the
  // duplicate is the same defect seen from the other side, and it is the entry
  // the cart removal below has to be able to find exactly once.
  expect(entries).toHaveLength(1);
  expect(entries[0].productId).toBe(productId);
});

it("removes only its own product from the cart", async () => {
  const userId = hexId();
  const removed = hexId();
  const kept = hexId();
  const shopId = hexId();

  await updateUserAnalytics({ userId, productId: removed, shopId, action: "add_to_cart" });
  await updateUserAnalytics({ userId, productId: kept, shopId, action: "add_to_cart" });
  await updateUserAnalytics({ userId, productId: removed, shopId, action: "remove_from_cart" });

  const entries = await readActions(userId);
  expect(entries.map((entry) => `${entry.action}:${entry.productId}`)).toEqual([
    `add_to_cart:${kept}`,
  ]);
});

it("keeps the newest hundred actions when the cap is reached", async () => {
  const userId = hexId();
  const shopId = hexId();
  const seeded = Array.from({ length: 100 }, (_, index) => ({
    productId: `seed-${index}`,
    shopId,
    action: "product_view",
    timestamp: new Date().toISOString(),
  }));
  await prisma.userAnalytics.create({
    data: { userId, lastVisited: new Date(), actions: seeded },
  });

  const newest = hexId();
  await updateUserAnalytics(view(userId, newest, shopId));

  const entries = await readActions(userId);
  expect(entries).toHaveLength(100);
  // The oldest entry went, not the newest one, and the new event is on the end.
  expect(entries[0].productId).toBe("seed-1");
  expect(entries[99].productId).toBe(newest);
});

it("stamps the visit for a buyer who has no row yet", async () => {
  const userId = hexId();
  const productId = hexId();

  await updateUserAnalytics({
    ...view(userId, productId, hexId()),
    country: "EG",
    city: "Cairo",
    device: "mobile",
  });

  const row = await read(userId);
  expect(row.country).toBe("EG");
  expect(row.city).toBe("Cairo");
  expect(row.device).toBe("mobile");
  expect(row.lastVisited).toBeInstanceOf(Date);
  // `lastTrained` is not nullable in the schema: a row written without it makes
  // every later read of this collection throw, not just this buyer's.
  expect(row.lastTrained).toBeInstanceOf(Date);
  expect((row.actions as any[]).map((entry) => entry.productId)).toEqual([productId]);
});

it("loses none of five events that arrive together", async () => {
  const userId = hexId();
  const products = Array.from({ length: 5 }, () => hexId());
  const shopId = hexId();

  await Promise.all(products.map((productId) => updateUserAnalytics(view(userId, productId, shopId))));

  const seen = (await readActions(userId)).map((entry) => entry.productId).sort();
  // Every writer but one has to lose the swap and merge into what the winner
  // wrote; the bound on attempts is what this case is sized against.
  expect(seen).toEqual([...products].sort());
});
