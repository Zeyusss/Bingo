/**
 * A burst of visits for one shop, and what the writer does when it cannot keep up.
 *
 * Why this file exists (row 428): the maps were incremented by reading them,
 * changing one key and writing the whole map back under a compare-and-swap. That
 * loses no increment, but it can give up: ten attempts that each found the row
 * changed threw, and the caller parks the event (row 575), so the visit is never
 * counted at all. A burst is exactly when ten attempts in a row fail, so the harm
 * is not a rare race - it is the busiest day that is wrong, and nothing in the
 * dashboard says so.
 *
 * The first case is the one that carries the fix: 32 visits for one shop at the
 * same moment, three times over. It asserts two things - no call rejects, and every
 * visit is in the map - so it fails against a writer that parks events under load
 * and against one that silently drops increments.
 *
 * A mocked client cannot show this: the property is about how two writers meet
 * inside one document, which is a property of the database.
 *
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let updateShopAnalytics: (event: any) => Promise<void>;
let MAX_COUNTRIES: number;
let MAX_DEVICES: number;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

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
      geoStats: true,
      deviceStats: true,
    },
  });
  return row as any;
};

// Alphabetic only: a place key may not contain a digit, and a digit here would send
// the visit to "Unknown" and quietly test nothing.
const letters = (n: number) => {
  let out = "";
  let i = n;
  do {
    out = String.fromCharCode(65 + (i % 26)) + out;
    i = Math.floor(i / 26) - 1;
  } while (i >= 0);
  return out;
};

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/shop-analytics-burst.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "A standalone mongod has no transactions, and the Prisma Mongo client uses one for deleteMany.",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ updateShopAnalytics, MAX_COUNTRIES, MAX_DEVICES } = require(
    "../../apps/kafka-service/src/services/analytics.service",
  ));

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

// The burst. Every call is fired before any of them is awaited, so they all reach
// the write together; a settled result per call is what the cases count.
const burst = (shopId: string, count: number, fields: Record<string, string>) =>
  Promise.allSettled(
    Array.from({ length: count }, () => updateShopAnalytics(visit(shopId, fields))),
  );

const reasons = (results: PromiseSettledResult<unknown>[]) =>
  results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => String(r.reason?.message ?? r.reason).slice(0, 160));

it("counts every visit of a 32-visit burst, and rejects none of them", async () => {
  // Three rounds: the failure this file is about is a race, so one round can get
  // lucky. Each round uses its own shop, so the rounds cannot prop each other up.
  for (let round = 0; round < 3; round++) {
    const shopId = hexId();
    const results = await burst(shopId, 32, { country: "Egypt", city: "Cairo", device: "mobile" });

    // The assertion that carries the fix. A writer that gives up after ten attempts
    // rejects here, and the caller parks the event, so the visit is never counted.
    expect(reasons(results)).toEqual([]);

    const row = await readShop(shopId);
    // The second half of the same harm: a writer that keeps every call but writes
    // the map it read loses increments silently. 32 visits, 32 counted, every map.
    expect(row.countryStats).toEqual({ Egypt: 32 });
    expect(row.cityStats).toEqual({ Cairo: 32 });
    expect(row.deviceStats).toEqual({ mobile: 32 });
    expect(row.geoStats).toEqual({ Egypt: { Cairo: 32 } });
  }
});

it("keeps counting a key the map already holds once the map is at its cap", async () => {
  const shopId = hexId();
  const full: Record<string, number> = {};
  for (let i = 0; i < MAX_COUNTRIES; i++) full[letters(i)] = 1;
  await prisma.shopAnalytics.create({
    data: {
      shopId,
      totalVisitors: 0,
      lastVisitedAt: new Date(),
      countryStats: full,
      cityStats: {},
      geoStats: {},
      deviceStats: {},
    },
  });

  // "A" is one of the keys the full map already holds. The cap bounds how many
  // keys a map has, not how high one of them counts, so all eight must land.
  const results = await burst(shopId, 8, { country: "A" });
  expect(reasons(results)).toEqual([]);

  const row = await readShop(shopId);
  expect(row.countryStats.A).toBe(9);
  expect(Object.keys(row.countryStats)).toHaveLength(MAX_COUNTRIES);
});

it("spills a visit to a new key once the map is at its cap, and counts it", async () => {
  const shopId = hexId();
  const full: Record<string, number> = {};
  for (let i = 0; i < MAX_COUNTRIES; i++) full[letters(i)] = 1;
  await prisma.shopAnalytics.create({
    data: {
      shopId,
      totalVisitors: 0,
      lastVisitedAt: new Date(),
      countryStats: full,
      cityStats: {},
      geoStats: {},
      deviceStats: {},
    },
  });

  // A country that is not in the map, and the map has no room for it: the visit is
  // filed under "Other" rather than parked, and the map grows by exactly that one
  // key. Eight at once, because the decision to spill has to hold under the burst
  // that made it necessary.
  const results = await burst(shopId, 8, { country: "Zzz Land" });
  expect(reasons(results)).toEqual([]);

  const row = await readShop(shopId);
  expect(row.countryStats["Other"]).toBe(8);
  expect(Object.keys(row.countryStats)).toHaveLength(MAX_COUNTRIES + 1);
});

it("holds the cap when eight new keys race for the last slot", async () => {
  const shopId = hexId();
  // One slot left: the map is one short of its cap, and eight different new
  // countries arrive at once. The cap is a property of the document, so it has to
  // hold against the burst, not just against a single write that read a full map.
  const nearlyFull: Record<string, number> = {};
  for (let i = 0; i < MAX_COUNTRIES - 1; i++) nearlyFull[letters(i)] = 1;
  await prisma.shopAnalytics.create({
    data: {
      shopId,
      totalVisitors: 0,
      lastVisitedAt: new Date(),
      countryStats: nearlyFull,
      cityStats: {},
      geoStats: {},
      deviceStats: {},
    },
  });

  const names = ["Zed One", "Zed Two", "Zed Three", "Zed Four", "Zed Five", "Zed Six", "Zed Seven", "Zed Eight"];
  const results = await Promise.allSettled(
    names.map((country) => updateShopAnalytics(visit(shopId, { country }))),
  );
  expect(reasons(results)).toEqual([]);

  const row = await readShop(shopId);
  const counts = Object.values(row.countryStats as Record<string, number>);
  // Every visit counts, wherever it was filed.
  expect(counts.reduce((a, b) => a + b, 0)).toBe(MAX_COUNTRIES - 1 + names.length);
  // And the map stays bounded: one slot, one spill key. A writer that added every
  // racing key would be eight keys over.
  expect(Object.keys(row.countryStats).length).toBeLessThanOrEqual(MAX_COUNTRIES + 1);
  expect(row.countryStats["Other"]).toBeGreaterThanOrEqual(names.length - 1);
});

it("caps the device map at MAX_DEVICES keys plus Other, and counts every visit", async () => {
  // The device map is the one map a client controls the key of, so it is the one a
  // single visitor can push past its cap by sending a new label each time. The spill
  // key is the escape hatch: a key past the cap is filed under "Other", which must
  // stay unconditioned or the visit would be lost.
  const shopId = hexId();
  const devices = Array.from({ length: MAX_DEVICES + 8 }, (_, i) => `Device ${letters(i)}`);

  const results = await Promise.allSettled(
    devices.map((device) => updateShopAnalytics(visit(shopId, { device }))),
  );
  expect(reasons(results)).toEqual([]);

  const row = await readShop(shopId);
  const counts = Object.values(row.deviceStats as Record<string, number>);
  // Bounded at the cap plus the one spill key, and every event counted exactly
  // once: a map that dropped the spill would total less than the events sent.
  expect(Object.keys(row.deviceStats).length).toBeLessThanOrEqual(MAX_DEVICES + 1);
  expect(counts.reduce((a, b) => a + b, 0)).toBe(devices.length);
  expect(row.deviceStats["Other"]).toBeGreaterThanOrEqual(1);
});

it("reaches the visitor total for distinct visitors", async () => {
  // `totalVisitors` is the field the shipped command put in two operators at once,
  // so the server refused every new-visitor write and the total sat at zero while
  // the maps grew. This case carries a userId, which is what makes isNewVisitor
  // true - the burst cases without one never build the conflicting command.
  const shopId = hexId();
  // A userId is an ObjectID column, so these have to be real hex ids.
  const visitors = Array.from({ length: 6 }, () => hexId());

  const results = await Promise.allSettled(
    visitors.map((userId) => updateShopAnalytics(visit(shopId, { userId, country: "Egypt" }))),
  );
  expect(reasons(results)).toEqual([]);

  const row = await readShop(shopId);
  expect(row.totalVisitors).toBe(visitors.length);
  // And the maps still counted the same events.
  const counts = Object.values(row.countryStats as Record<string, number>);
  expect(counts.reduce((a, b) => a + b, 0)).toBe(visitors.length);
});
