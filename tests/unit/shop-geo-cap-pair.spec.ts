// Rows 413 and 428. The pair map is bounded by one total budget, and the bound has
// to be paid for where the reader can still add up: a capped pair that is RENAMED
// ("Other") is counted twice - once as the pair, again as that city's unattributed
// remainder - so the locations list totals more than the country card above it, and
// "Top City" can read "Other". A capped pair is therefore declined, not renamed.
//
// These cases drive the writer to a full pair map and then read the same row back
// through the reader, so the claim is measured across both halves rather than
// argued from one of them.
const rows: any[] = [];
const matches = (row: any, where: any) =>
  Object.entries(where).every(([k, v]: [string, any]) =>
    v && typeof v === "object" && "equals" in v && !(v instanceof Date)
      ? JSON.stringify(row[k]) === JSON.stringify(v.equals)
      : v instanceof Date
        ? +row[k] === +v
        : row[k] === v
  );

const SHOP = "aaaaaaaaaaaaaaaaaaaaaaaa";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    uniqueShopVisitors: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({})), upsert: jest.fn(async () => ({})) },
    shops: { findUnique: jest.fn(async () => ({ id: "aaaaaaaaaaaaaaaaaaaaaaaa" })) },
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

import { updateShopAnalytics, MAX_PAIRS_TOTAL } from "../../apps/kafka-service/src/services/analytics.service";
import { fetchShopVisitorAnalytics } from "../../apps/seller-service/src/utils/dashboardData";

const visit = (country: string, city: string) =>
  updateShopAnalytics({ shopId: SHOP, action: "product_view", country, city });

// Alphabetic only: a place key may not contain a digit, and a digit here would
// send the visit to "Unknown" and quietly test nothing.
const letters = (n: number) => {
  let out = "";
  let i = n;
  do {
    out = String.fromCharCode(65 + (i % 26)) + out;
    i = Math.floor(i / 26) - 1;
  } while (i >= 0);
  return out;
};

// Three paired visits, and a pair map whose key count is exactly MAX_PAIRS_TOTAL:
// the spare keys carry no visits, so the reader sees three pairs while the writer
// sees a full map. That is the only way to be at the cap and still compare the
// reader's totals without them being cut off by its own list limit.
const seedFullPairMap = () => {
  const geoStats: Record<string, Record<string, number>> = { Egypt: { Cairo: 1, Giza: 1, Aswan: 1 } };
  for (let i = 3; i < MAX_PAIRS_TOTAL; i++) geoStats.Egypt[`Spare${letters(i)}`] = 0;
  rows.push({
    shopId: SHOP,
    totalVisitors: 3,
    countryStats: { Egypt: 3 },
    cityStats: { Cairo: 1, Giza: 1, Aswan: 1 },
    geoStats,
    deviceStats: null,
    updatedAt: new Date(5),
  });
};

beforeEach(() => { rows.length = 0; jest.clearAllMocks(); });

const readAnalytics = () => fetchShopVisitorAnalytics("seller1") as any;
const totalOf = (entries: any[]) => entries.reduce((n, e) => n + e.visitors, 0);
const countryTotal = () =>
  Object.values(rows[0].countryStats).reduce((n: number, v: any) => n + v, 0);

it("declines the pair rather than renaming it when the pair map is full", async () => {
  seedFullPairMap();
  expect(Object.keys(rows[0].geoStats.Egypt)).toHaveLength(MAX_PAIRS_TOTAL);

  await visit("Egypt", "Luxor");

  expect(rows[0].geoStats.Egypt.Luxor).toBeUndefined();
  // The defect this replaces: the visit would have been filed under "Other".
  expect(rows[0].geoStats.Egypt.Other).toBeUndefined();
  // Declining the pair loses nothing: both flat maps still count the visit.
  expect(rows[0].countryStats.Egypt).toBe(4);
  expect(rows[0].cityStats.Luxor).toBe(1);
});

it("does not count a capped pair twice: locations still total the country card", async () => {
  seedFullPairMap();
  await visit("Egypt", "Luxor");
  const r = await readAnalytics();

  // Cairo, Giza, Aswan from the pairs, Luxor from the remainder: four visits, and
  // the country card says four.
  expect(totalOf(r.locations)).toBe(countryTotal());
  expect(totalOf(r.locations)).toBe(4);
  expect(r.locations.map((l: any) => l.state).sort()).toEqual(["Aswan", "Cairo", "Giza", "Luxor"]);
  expect(r.locations.map((l: any) => l.state)).not.toContain("Other");
  expect(r.topState.state).not.toBe("Other");
});

it("still counts a pair that is already in the map when the budget is full", async () => {
  seedFullPairMap();
  await visit("Egypt", "Cairo"); // an existing pair, not a new one

  expect(rows[0].geoStats.Egypt.Cairo).toBe(2);
  const r = await readAnalytics();
  expect(totalOf(r.locations)).toBe(countryTotal());
  expect(r.topState.state).toBe("Cairo");
});
