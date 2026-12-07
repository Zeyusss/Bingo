// Row 428. The country and city a visit reports become keys in one Mongo document
// per shop. Unvalidated, a client can grow that document until it hits 16 MB. Keys
// must look like place names and their number is capped; the rest is counted under
// "Unknown" or "Other" so the visit still counts and the document stays bounded.
const rows: any[] = [];
const matches = (row: any, where: any) =>
  Object.entries(where).every(([k, v]: [string, any]) =>
    v && typeof v === "object" && "equals" in v && !(v instanceof Date)
      ? JSON.stringify(row[k]) === JSON.stringify(v.equals)
      : v instanceof Date
        ? +row[k] === +v
        : row[k] === v
  );

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    uniqueShopVisitors: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({})), upsert: jest.fn(async () => ({})) },
    shopAnalytics: {
      findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.shopId === where.shopId) ?? null),
      create: jest.fn(async ({ data }: any) => {
        rows.push({ ...data, updatedAt: new Date(1) });
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = rows.find((r) => matches(r, where));
        if (!row) return { count: 0 };
        for (const [k, v] of Object.entries<any>(data)) {
          row[k] = v && typeof v === "object" && "increment" in v ? (row[k] || 0) + v.increment : v;
        }
        row.updatedAt = new Date(+row.updatedAt + 1);
        return { count: 1 };
      }),
    },
  },
}));

import { updateShopAnalytics } from "../../apps/kafka-service/src/services/analytics.service";

const SHOP = "aaaaaaaaaaaaaaaaaaaaaaaa";
beforeEach(() => { rows.length = 0; });

const visit = (country: any, city: any) =>
  updateShopAnalytics({ shopId: SHOP, action: "product_view", country, city });

it("files a key that is not a place name under Unknown, still counting the visit", async () => {
  await visit("Egypt", "Cairo");
  await visit("$where", "a.b");
  await visit("x".repeat(65), "Giza");
  await visit("Egypt", "<script>alert(1)</script>");
  expect(rows[0].countryStats).toEqual({ Egypt: 2, Unknown: 2 });
  // The visits with an unusable city still count in the flat maps, but they are
  // not paired: a pair under a city called "Unknown" is a pair that says nothing.
  // The reader reports them as the unattributed remainder instead.
  expect(rows[0].geoStats.Egypt).toEqual({ Cairo: 1 });
  // A dot is removed rather than kept: it is a path separator in a Mongo field name.
  expect(Object.keys(rows[0].cityStats)).not.toContain("a.b");
});

it("does not file a failed geolocation lookup as a pair", async () => {
  // What the browser sends when its lookup fails.
  await visit("Unknown", "Location Not Available");
  expect(rows[0].countryStats).toEqual({ Unknown: 1 });
  expect(rows[0].cityStats).toEqual({ "Location Not Available": 1 });
  expect(rows[0].geoStats).toEqual({});
});

it("does not take a prototype key for an existing one at the cap", async () => {
  const { MAX_COUNTRIES } = require("../../apps/kafka-service/src/services/analytics.service");
  const full: any = {};
  for (let i = 0; i < MAX_COUNTRIES; i++) full[`Land${String.fromCharCode(97 + (i % 26))}${"b".repeat(Math.floor(i / 26))}`] = 1;
  rows.push({ shopId: SHOP, totalVisitors: 0, countryStats: full, cityStats: {}, geoStats: {}, deviceStats: null, updatedAt: new Date(5) });
  // `"constructor" in {}` is true, so a membership test written with `in` would
  // keep this key past the cap and grow the document by one per prototype name.
  await visit("constructor", "Cairo");
  expect(Object.prototype.hasOwnProperty.call(rows[0].countryStats, "constructor")).toBe(false);
  expect(rows[0].countryStats.Other).toBe(1);
  expect(Object.keys(rows[0].countryStats)).toHaveLength(MAX_COUNTRIES + 1);
});

it("keeps real place names, including accents, apostrophes and hyphens", async () => {
  await visit("Côte d'Ivoire", "Saint-Étienne");
  expect(rows[0].geoStats).toEqual({ "Côte d'Ivoire": { "Saint-Étienne": 1 } });
});

it("stops growing the document at the cap and counts the rest as Other", async () => {
  const { MAX_COUNTRIES } = require("../../apps/kafka-service/src/services/analytics.service");
  const full: any = {};
  for (let i = 0; i < MAX_COUNTRIES; i++) full[`Land${String.fromCharCode(97 + (i % 26))}${"b".repeat(Math.floor(i / 26))}`] = 1;
  rows.push({ shopId: SHOP, totalVisitors: 0, countryStats: full, cityStats: {}, geoStats: {}, deviceStats: null, updatedAt: new Date(5) });
  await visit("Brandnewland", "Newtown");
  expect(Object.keys(rows[0].countryStats)).toHaveLength(MAX_COUNTRIES + 1);
  expect(rows[0].countryStats.Other).toBe(1);
  expect(rows[0].countryStats.Brandnewland).toBeUndefined();
  await visit("Brandnewland", "Newtown");
  expect(Object.keys(rows[0].countryStats)).toHaveLength(MAX_COUNTRIES + 1);
});
