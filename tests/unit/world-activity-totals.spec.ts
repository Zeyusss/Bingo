// Row 266. The seller's "Customer Orders Distribution" card says "Global order
// activity" over a list the server had already filtered to the countries its
// coordinate table knows. A country missing from that table lost its visitors and
// its orders from both the total and the list, and nothing said so: the number
// read as complete, which is worse than a wrong label.
//
// The shaping is what is tested here, not the database. `fetchShopWorldActivity`
// reads the shop's country stats and its paid orders' shipping addresses, and
// every country in either now comes back as a row. A row the map cannot place
// carries `placeable: false` and null coordinates so the card can name it instead
// of dropping it.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
    orders: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { fetchShopWorldActivity } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const orderIn = (id: string, country: string, city = "Somewhere") => ({
  id,
  shippingAddressSnapshot: { country, city },
});

const sum = (rows: any[], key: "orders" | "visitors") =>
  rows.reduce((total, row) => total + row[key], 0);

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.shopAnalytics.findUnique.mockResolvedValue({ countryStats: {} });
  db.orders.findMany.mockResolvedValue([]);
});

describe("the shop's global order activity", () => {
  it("counts a country the map cannot place, and says the map cannot place it", async () => {
    // Atlantis is not in the coordinate table. Its four visitors and two orders
    // used to vanish from both the total and the list.
    db.shopAnalytics.findUnique.mockResolvedValue({
      countryStats: { Egypt: 10, Atlantis: 4 },
    });
    db.orders.findMany.mockResolvedValue([
      orderIn("o1", "Egypt", "Cairo"),
      orderIn("o2", "Atlantis", "Poseidonia"),
      orderIn("o3", "Atlantis", "Poseidonia"),
    ]);

    const rows = await fetchShopWorldActivity("seller-1");

    expect(sum(rows, "orders")).toBe(3);
    expect(sum(rows, "visitors")).toBe(14);

    const atlantis = rows.find((row: any) => row.country === "Atlantis");
    expect(atlantis).toMatchObject({ orders: 2, visitors: 4, placeable: false });
    expect(atlantis.lat).toBeNull();
    expect(atlantis.lng).toBeNull();
    expect(atlantis.cities).toEqual(["Poseidonia"]);
  });

  it("counts orders from a country with no visitor stats at all", async () => {
    // Orders are read from shipping addresses and visitors from analytics; a
    // country can be in one and not the other. It counted for neither.
    db.shopAnalytics.findUnique.mockResolvedValue({ countryStats: { Egypt: 10 } });
    db.orders.findMany.mockResolvedValue([
      orderIn("o1", "Egypt", "Cairo"),
      orderIn("o2", "Narnia", "Cair Paravel"),
    ]);

    const rows = await fetchShopWorldActivity("seller-1");

    const narnia = rows.find((row: any) => row.country === "Narnia");
    expect(narnia).toMatchObject({ orders: 1, visitors: 0, placeable: false });
    expect(sum(rows, "orders")).toBe(2);
  });

  it("keeps a country the map can place on the map", async () => {
    // The control: the row a seller expects is unchanged, coordinates and all.
    db.shopAnalytics.findUnique.mockResolvedValue({ countryStats: { Egypt: 10 } });
    db.orders.findMany.mockResolvedValue([orderIn("o1", "Egypt", "Cairo")]);

    const rows = await fetchShopWorldActivity("seller-1");

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      country: "Egypt",
      orders: 1,
      visitors: 10,
      lat: 30.0444,
      lng: 31.2357,
      conversionRate: 10,
    });
  });

  it("marks a country the map can place as placeable, so the map can keep using it", async () => {
    db.shopAnalytics.findUnique.mockResolvedValue({ countryStats: { Egypt: 10 } });

    const rows = await fetchShopWorldActivity("seller-1");

    expect(rows[0].placeable).toBe(true);
  });

  it("still reports the orders of a shop with no analytics row", async () => {
    // The early return on a missing analytics row answered "no orders yet" to a
    // shop with orders in it.
    db.shopAnalytics.findUnique.mockResolvedValue(null);
    db.orders.findMany.mockResolvedValue([orderIn("o1", "Egypt", "Cairo")]);

    const rows = await fetchShopWorldActivity("seller-1");

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ country: "Egypt", orders: 1, visitors: 0 });
  });

  it("orders the rows by visitors, then orders, so the top country is the busiest", async () => {
    db.shopAnalytics.findUnique.mockResolvedValue({
      countryStats: { Egypt: 10, Germany: 40, Atlantis: 40 },
    });

    const rows = await fetchShopWorldActivity("seller-1");

    expect(rows.map((row: any) => row.country)).toEqual(["Atlantis", "Germany", "Egypt"]);
  });
});
