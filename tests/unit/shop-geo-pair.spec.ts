// Rows 413 and 428. A visit's country and city were stored as two unrelated maps,
// so no city could be traced to its country. The writer now also stores the pair,
// geoStats { country: { city: n } }, in the same increment as the flat maps.
const rows: any[] = [];
jest.mock("@packages/libs/prisma", () => {
  const { applyShopStats } = require("./shop-stats-fake");
  return {
  __esModule: true,
  default: {
    uniqueShopVisitors: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({})), upsert: jest.fn(async () => ({})) },
    shopAnalytics: {
      findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.shopId === where.shopId) ?? null),
      create: jest.fn(async ({ data }: any) => {
        rows.push({ ...data, updatedAt: new Date(1) });
      }),
    },
    // One `update` command with `$inc` on map paths (row 428): the fake applies it.
    $runCommandRaw: jest.fn(async (command: any) => applyShopStats(rows, command)),
  },
  };
});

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
  expect(rows[0].geoStats ?? {}).toEqual({});
});

it("a row written before geoStats existed gains pairs without losing its flat maps", async () => {
  rows.push({ shopId: SHOP, totalVisitors: 5, countryStats: { EG: 4 }, cityStats: { Cairo: 4 }, deviceStats: null, updatedAt: new Date(5) });
  await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "EG", city: "Cairo" });
  expect(rows[0].geoStats).toEqual({ EG: { Cairo: 1 } });
  expect(rows[0].cityStats).toEqual({ Cairo: 5 });
});
