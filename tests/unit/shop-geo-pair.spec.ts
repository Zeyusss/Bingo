// Rows 413 and 428. A visit's country and city were stored as two unrelated maps,
// so no city could be traced to its country. The writer now also stores the pair,
// geoStats { country: { city: n } }, and carries it through the compare-and-swap.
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

it("keeps a city with its country", async () => {
  await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "EG", city: "Cairo" });
  await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "EG", city: "Cairo" });
  await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "FR", city: "Cairo" });
  expect(rows[0].geoStats).toEqual({ EG: { Cairo: 2 }, FR: { Cairo: 1 } });
  // The flat maps are unchanged: the old reader keeps working.
  expect(rows[0].cityStats).toEqual({ Cairo: 3 });
  expect(rows[0].countryStats).toEqual({ EG: 2, FR: 1 });
});

it("records no pair when the visit carries only one half", async () => {
  await updateShopAnalytics({ shopId: SHOP, action: "product_view", city: "Cairo" });
  await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "EG" });
  expect(rows[0].geoStats).toEqual({});
});

it("a row written before geoStats existed gains pairs without losing its flat maps", async () => {
  rows.push({ shopId: SHOP, totalVisitors: 5, countryStats: { EG: 4 }, cityStats: { Cairo: 4 }, deviceStats: null, updatedAt: new Date(5) });
  await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "EG", city: "Cairo" });
  expect(rows[0].geoStats).toEqual({ EG: { Cairo: 1 } });
  expect(rows[0].cityStats).toEqual({ Cairo: 5 });
});
