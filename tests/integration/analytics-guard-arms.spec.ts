/**
 * The compare-and-swap guard on the buyer's action history has two arms, and a row
 * opened the way the product opens one needs the second.
 *
 * `userAnalytics.actions` is written with a compare-and-swap: the write only lands
 * if the row is still the one that was read. The guard carries the value that was
 * read (a Json `equals` on the array) and `updatedAt`.
 *
 * A row whose `actions` is absent has nothing for the `equals` arm to compare - and
 * a Json `equals` cannot match an absent field at all - so on such a row `updatedAt`
 * is the only arm holding. That is not a hypothetical shape: a buyer's row is created
 * without `actions` by anything that writes only `lastVisited`.
 *
 * So this file opens the row the way the product opens it and runs the real handler
 * concurrently. Drop the `updatedAt` arm and this case fails; drop the `equals` arm
 * and the user-analytics concurrency spec fails. Neither arm is redundant, and this
 * is the file that says so for the absent-value one.
 *
 * The shop's maps left that group in row 428: they are incremented by Mongo in one
 * update whose filter holds the cap, so there is no read for a guard to compare
 * against. The first case below keeps the shape that used to need the second arm - a
 * shopAnalytics row opened with no maps at all, the way
 * apps/seller-service/src/controllers/seller/analytics.ts opens one - because that
 * row still has to end up holding every city. It passes now for a different reason,
 * and it fails if the increment stops creating the keys it needs.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let updateUserAnalytics: (event: any) => Promise<void>;
let updateShopAnalytics: (event: any) => Promise<void>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const readShop = async (shopId: string) => {
  const row = await prisma.shopAnalytics.findUnique({ where: { shopId } });
  return row as any;
};

const readActions = async (userId: string): Promise<any[]> => {
  const row = (await prisma.userAnalytics.findUnique({
    where: { userId },
    select: { actions: true },
  })) as any;
  return Array.isArray(row?.actions) ? row.actions : [];
};

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/analytics-guard-arms.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ updateUserAnalytics } = require("../../apps/kafka-service/src/services/analytics.service"));
  ({ updateShopAnalytics } = require("../../apps/kafka-service/src/services/analytics.service"));

  await prisma.$runCommandRaw({
    createIndexes: "userAnalytics",
    indexes: [{ key: { userId: 1 }, name: "userId_1", unique: true }],
  });
  await prisma.$runCommandRaw({
    createIndexes: "shopAnalytics",
    indexes: [{ key: { shopId: 1 }, name: "shopId_1", unique: true }],
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  for (const collection of ["userAnalytics", "shopAnalytics", "uniqueShopVisitors", "productAnalytics"]) {
    await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
  }
});

it("keeps three cities when the shop row was opened with no maps at all", async () => {
  const shopId = hexId();

  // Exactly the shape apps/seller-service/src/controllers/seller/analytics.ts
  // creates: no countryStats, no cityStats, no deviceStats.
  await prisma.shopAnalytics.upsert({
    where: { shopId },
    update: { lastVisitedAt: new Date() },
    create: { shopId, totalVisitors: 1, lastVisitedAt: new Date() },
  });
  // Prisma reads an absent Json field as null; what matters is that there is no
  // map to compare against, not which of the two absences it is.
  expect((await readShop(shopId)).cityStats).toBeNull();

  const cities = ["Cairo", "Giza", "Alexandria"];
  await Promise.all(
    cities.map((city) => updateShopAnalytics({ action: "shop_visit", shopId, city })),
  );

  // A row with no maps has nothing for a guard to compare against, which is why the
  // maps are incremented rather than written back: each city's `$inc` creates its key
  // in the document, so no write has to see what another wrote.
  expect((await readShop(shopId)).cityStats).toEqual({
    Cairo: 1,
    Giza: 1,
    Alexandria: 1,
  });
});

it("keeps both views when the buyer row has no actions at all", async () => {
  const userId = hexId();

  // A row opened by anything that writes only lastVisited, which is what the
  // absent case looks like: `actions` is not an empty array, it is not there.
  await prisma.userAnalytics.create({ data: { userId, lastVisited: new Date() } });

  const first = hexId();
  const second = hexId();
  await Promise.all([
    updateUserAnalytics({ userId, productId: first, shopId: hexId(), action: "product_view" }),
    updateUserAnalytics({ userId, productId: second, shopId: hexId(), action: "product_view" }),
  ]);

  // Two entries, not one: the second attempt read a row whose `actions` was absent,
  // so only `updatedAt` could tell it that the row had moved.
  expect((await readActions(userId)).map((entry) => entry.productId).sort()).toEqual(
    [first, second].sort(),
  );
});
