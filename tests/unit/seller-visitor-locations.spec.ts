// Row 413. "Top Cities & States" filed every city under the first country key and
// printed "1 states" for every country, a constant. The stored data cannot tell
// which country a city is in: cityStats is a map of city -> visitors with no
// country on it (the writer keys it by city alone), so for a shop with visitors
// from two countries a city's country is unknown, and the honest answer is to say
// so rather than name the first key. With exactly one country every city is that
// country's, which is the only case the data can answer. A state count is not
// recorded anywhere, so none is reported.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { fetchShopVisitorAnalytics } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const seed = (countryStats: any, cityStats: any, geoStats?: any) => {
  db.shops.findUnique.mockResolvedValue({ id: "shop1" });
  db.shopAnalytics.findUnique.mockResolvedValue({
    totalVisitors: 10,
    countryStats,
    cityStats,
    ...(geoStats ? { geoStats } : {}),
  });
};

beforeEach(() => jest.clearAllMocks());

describe("seller visitor locations", () => {
  it("does not file two cities from two countries under the first country", async () => {
    seed({ Egypt: 6, Germany: 4 }, { Cairo: 6, Berlin: 4 });
    const r: any = await fetchShopVisitorAnalytics("seller1");

    const byCity = Object.fromEntries(r.locations.map((l: any) => [l.state, l.country]));
    // Neither city may claim "Egypt" (the first key) on the strength of key order.
    expect(byCity.Berlin).not.toBe("Egypt");
    expect(byCity.Cairo).toBe("Unknown");
    expect(byCity.Berlin).toBe("Unknown");
  });

  it("does not report a state count or a city list it cannot know", async () => {
    seed({ Egypt: 6, Germany: 4 }, { Cairo: 6, Berlin: 4 });
    const r: any = await fetchShopVisitorAnalytics("seller1");

    for (const c of r.countries) {
      expect(c.states).toBeNull();
      expect(c.cities).toBeNull();
    }
  });

  it("still names the country when there is only one, and lists its cities", async () => {
    seed({ Egypt: 10 }, { Cairo: 6, Giza: 4 });
    const r: any = await fetchShopVisitorAnalytics("seller1");

    expect(r.locations.map((l: any) => l.country)).toEqual(["Egypt", "Egypt"]);
    expect(r.countries[0].cities.sort()).toEqual(["Cairo", "Giza"]);
    expect(r.countries[0].states).toBeNull();
  });

  // Rows 413 and 428: the storage now keeps a city with its country.
  it("files a city under the country it was reported with", async () => {
    seed(
      { Egypt: 6, Germany: 4 },
      { Cairo: 6, Berlin: 4 },
      { Egypt: { Cairo: 6 }, Germany: { Berlin: 4 } }
    );
    const r: any = await fetchShopVisitorAnalytics("seller1");
    const byCity = Object.fromEntries(r.locations.map((l: any) => [l.state, l.country]));
    expect(byCity).toEqual({ Cairo: "Egypt", Berlin: "Germany" });
    const egypt = r.countries.find((c: any) => c.country === "Egypt");
    expect(egypt.cities).toEqual(["Cairo"]);
  });

  it("keeps the same city name in two countries apart", async () => {
    seed(
      { Egypt: 3, France: 2 },
      { Cairo: 5 },
      { Egypt: { Cairo: 3 }, France: { Cairo: 2 } }
    );
    const r: any = await fetchShopVisitorAnalytics("seller1");
    expect(r.locations.map((l: any) => [l.country, l.visitors])).toEqual([
      ["Egypt", 3],
      ["France", 2],
    ]);
  });

  it("says Unknown for the visits written before pairs existed, and counts them once", async () => {
    // 4 old Cairo visits with no pair, plus 2 new paired ones, two countries.
    seed(
      { Egypt: 4, Germany: 2 },
      { Cairo: 4, Berlin: 2 },
      { Germany: { Berlin: 2 } }
    );
    const r: any = await fetchShopVisitorAnalytics("seller1");
    expect(r.locations.map((l: any) => [l.state, l.country, l.visitors])).toEqual([
      ["Cairo", "Unknown", 4],
      ["Berlin", "Germany", 2],
    ]);
    expect(r.locations.reduce((n: number, l: any) => n + l.visitors, 0)).toBe(6);
    expect(r.locations.map((l: any) => l.percentage)).toEqual([67, 33]);
  });
});
