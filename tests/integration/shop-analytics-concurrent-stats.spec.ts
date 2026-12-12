/**
 * Two events for one shop, at the same moment, against a real MongoDB.
 *
 * Why this file exists: `updateShopAnalytics` keeps a shop's country, city and
 * device breakdowns in JSON maps and increments them by reading the map,
 * changing the key in memory and writing the whole map back. Two events that read
 * the same map both write their own copy, so one increment is lost - silently, and
 * the shortfall grows with traffic, so the busiest day is the most wrong. The
 * seller's dashboard reads these maps.
 *
 * A mocked client cannot show this: the property is that two writers that read the
 * same map cannot both land a write, which is a property of the database. The
 * replica set is needed because the Prisma Mongo client uses a transaction for
 * `deleteMany`.
 *
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

// Deliberately not falling back to DATABASE_URL: this suite empties the
// collections it uses, and a fallback would point it at whatever database the
// service is configured for.
const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let updateShopAnalytics: (event: any) => Promise<void>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

// No `userId` by default: a visit from a signed-in buyer also runs the
// `uniqueShopVisitors` upsert first, and those extra round trips stagger two
// concurrent calls so that they stop overlapping at the map write - the case would
// then pass on the read-modify-write too. Without it both calls reach the read
// together, which is the collision this file is about.
const visit = (shopId: string, fields: Record<string, string> = {}) => ({
  action: "shop_visit",
  shopId,
  ...fields,
});

const readShop = async (shopId: string) => {
  const row = await prisma.shopAnalytics.findUnique({
    where: { shopId },
    select: {
      totalVisitors: true,
      countryStats: true,
      cityStats: true,
      deviceStats: true,
      lastVisitedAt: true,
    },
  });
  return row as any;
};

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/shop-analytics-concurrent-stats.spec.ts");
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
  ({ updateShopAnalytics } = require("../../apps/kafka-service/src/services/analytics.service"));

  // The unique indexes the schema declares and `prisma db push` creates: one row
  // per shop, and one visitor row per shop and buyer. Without them the create path
  // has nothing to collide with and the cases that race a create pass for the
  // wrong reason.
  await prisma.$runCommandRaw({
    createIndexes: "shopAnalytics",
    indexes: [{ key: { shopId: 1 }, name: "shopId_1", unique: true }],
  });
  await prisma.$runCommandRaw({
    createIndexes: "uniqueShopVisitors",
    indexes: [{ key: { shopId: 1, userId: 1 }, name: "shopId_1_userId_1", unique: true }],
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.$runCommandRaw({ delete: "shopAnalytics", deletes: [{ q: {}, limit: 0 }] });
  await prisma.$runCommandRaw({ delete: "uniqueShopVisitors", deletes: [{ q: {}, limit: 0 }] });
});

it("counts every country when four visits for one shop arrive together", async () => {
  const shopId = hexId();
  const countries = ["Egypt", "Saudi Arabia", "United Arab Emirates", "Kuwait"];

  await Promise.all(countries.map((country) => updateShopAnalytics(visit(shopId, { country }))));

  const row = await readShop(shopId);
  // The harm this file is about: the later write replaced the map it read, so a
  // country is missing from the seller's breakdown and nothing says so.
  expect(row.countryStats).toEqual({ Egypt: 1, "Saudi Arabia": 1, "United Arab Emirates": 1, Kuwait: 1 });
});

it("counts four for one country when four visits arrive together", async () => {
  const shopId = hexId();

  await Promise.all([
    updateShopAnalytics(visit(shopId, { country: "Egypt" })),
    updateShopAnalytics(visit(shopId, { country: "Egypt" })),
    updateShopAnalytics(visit(shopId, { country: "Egypt" })),
    updateShopAnalytics(visit(shopId, { country: "Egypt" })),
  ]);

  const row = await readShop(shopId);
  expect(row.countryStats).toEqual({ Egypt: 4 });
});

it("counts every city when three visits for one shop arrive together", async () => {
  const shopId = hexId();
  const cities = ["Cairo", "Alexandria", "Giza"];

  await Promise.all(cities.map((city) => updateShopAnalytics(visit(shopId, { city }))));

  const row = await readShop(shopId);
  expect(row.cityStats).toEqual({ Cairo: 1, Alexandria: 1, Giza: 1 });
});

it("counts every device when three visits for one shop arrive together", async () => {
  const shopId = hexId();
  const devices = ["mobile", "desktop", "tablet"];

  await Promise.all(devices.map((device) => updateShopAnalytics(visit(shopId, { device }))));

  const row = await readShop(shopId);
  // deviceStats is the third map and races the same way; a patch that names two
  // maps must not leave it out.
  expect(row.deviceStats).toEqual({ mobile: 1, desktop: 1, tablet: 1 });
});

it("counts every map at once when three full visits arrive together", async () => {
  const shopId = hexId();

  await Promise.all([
    updateShopAnalytics(visit(shopId, { country: "Egypt", city: "Cairo", device: "mobile" })),
    updateShopAnalytics(visit(shopId, { country: "Egypt", city: "Alexandria", device: "desktop" })),
    updateShopAnalytics(visit(shopId, { country: "Egypt", city: "Giza", device: "tablet" })),
  ]);

  const row = await readShop(shopId);
  expect(row.countryStats).toEqual({ Egypt: 3 });
  expect(row.cityStats).toEqual({ Cairo: 1, Alexandria: 1, Giza: 1 });
  expect(row.deviceStats).toEqual({ mobile: 1, desktop: 1, tablet: 1 });
});

it("opens the row for a shop that has none, with the visit and its maps", async () => {
  const shopId = hexId();

  await updateShopAnalytics(
    visit(shopId, { country: "Egypt", city: "Cairo", device: "mobile", userId: hexId() }),
  );

  const row = await readShop(shopId);
  expect(row.totalVisitors).toBe(1);
  expect(row.countryStats).toEqual({ Egypt: 1 });
  expect(row.cityStats).toEqual({ Cairo: 1 });
  expect(row.deviceStats).toEqual({ mobile: 1 });
  expect(row.lastVisitedAt).toBeInstanceOf(Date);
});
