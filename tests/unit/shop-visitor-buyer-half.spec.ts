// Row 860. A buyer's product view is shop traffic: the beacon already carries the
// shopId (apps/user-ui/src/shared/modules/product/product-details.page.tsx:80-98)
// and the consumer dropped it before the shop's stats, so a shop whose buyers never
// opened the shop's own page counted no visitor, no country, no city and no device.
// The row that the first event does create also has to count that visit: seeded 0,
// and with the visitor question asked only for shop visits, it never caught up.
const rows: any[] = [];
const seen = new Set<string>();

// The database's side of the write: the insert lands the document, the update
// applies its `$inc`. A fake that answered "done" would let a broken path pass.
const applyCommand = (command: any) => {
  if (Array.isArray(command.documents)) {
    const document = command.documents[0];
    const shopId = document.shopId?.$oid ?? document.shopId;
    if (rows.some((r) => r.shopId === shopId)) {
      return { n: 0, ok: 1, writeErrors: [{ index: 0, code: 11000, errmsg: "E11000 duplicate key" }] };
    }
    rows.push({ ...document, shopId });
    return { n: 1, ok: 1 };
  }
  const { q, u } = command.updates[0];
  const row = rows.find((r) => r.shopId === (q.shopId?.$oid ?? q.shopId));
  if (!row) return { n: 0, ok: 1 };
  for (const [path, by] of Object.entries<number>(u.$inc ?? {})) {
    const parts = path.split(".");
    if (parts.length === 1) {
      row[parts[0]] = (row[parts[0]] ?? 0) + by;
    } else {
      row[parts[0]] = row[parts[0]] ?? {};
      const leaf = parts.slice(1).join(".");
      row[parts[0]][leaf] = (row[parts[0]][leaf] ?? 0) + by;
    }
  }
  return { n: 1, ok: 1 };
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    uniqueShopVisitors: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        const key = `${data.shopId}:${data.userId}`;
        if (seen.has(key)) throw Object.assign(new Error("dup"), { code: "P2002" });
        seen.add(key);
        return data;
      }),
      update: jest.fn(async () => ({})),
    },
    shopAnalytics: { findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.shopId === where.shopId) ?? null) },
    $runCommandRaw: jest.fn(async (command: any) => applyCommand(command)),
  },
}));

import {
  countsAsShopTraffic,
  updateShopAnalytics,
} from "../../apps/kafka-service/src/services/analytics.service";

const SHOP = "aaaaaaaaaaaaaaaaaaaaaaaa";

beforeEach(() => {
  rows.length = 0;
  seen.clear();
});

describe("row 860: a buyer's product view is shop traffic", () => {
  it("creates the shop's row and counts the visit that created it", async () => {
    await updateShopAnalytics({
      shopId: SHOP,
      userId: "u1",
      action: "product_view",
      country: "EG",
      city: "Cairo",
      device: "mobile",
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].totalVisitors).toBe(1);
    expect(rows[0].countryStats).toEqual({ EG: 1 });
    expect(rows[0].cityStats).toEqual({ Cairo: 1 });
    expect(rows[0].deviceStats).toEqual({ mobile: 1 });
  });

  it("counts one buyer once however many products they open", async () => {
    for (let i = 0; i < 3; i++) {
      await updateShopAnalytics({
        shopId: SHOP,
        userId: "u1",
        action: "product_view",
        country: "EG",
        city: "Cairo",
      });
    }

    expect(rows[0].totalVisitors).toBe(1);
    // The visits still add up: the counter is visitors, the maps are visits.
    expect(rows[0].countryStats).toEqual({ EG: 3 });
  });

  it("counts a second buyer whose view arrives on the increment path, not the create", async () => {
    // The row already exists after the first buyer, so this view loses the create
    // and goes through the increment - which is the path a burst takes. The visit
    // has to be counted there too, or the wiring would record a write and no
    // visitor.
    await updateShopAnalytics({ shopId: SHOP, userId: "u1", action: "product_view", country: "EG" });
    await updateShopAnalytics({ shopId: SHOP, userId: "u2", action: "product_view", country: "FR" });

    expect(rows).toHaveLength(1);
    expect(rows[0].totalVisitors).toBe(2);
    expect(rows[0].countryStats).toEqual({ EG: 1, FR: 1 });
  });

  it("still counts a shop visit", async () => {
    await updateShopAnalytics({ shopId: SHOP, userId: "u2", action: "shop_visit", country: "FR" });

    expect(rows[0].totalVisitors).toBe(1);
    expect(rows[0].countryStats).toEqual({ FR: 1 });
  });

  it("knows which events are shop traffic", () => {
    expect(countsAsShopTraffic({ action: "shop_visit", shopId: SHOP })).toBe(true);
    expect(countsAsShopTraffic({ action: "product_view", shopId: SHOP })).toBe(true);
    // A product view with no shop names no shop to file it under.
    expect(countsAsShopTraffic({ action: "product_view" })).toBe(false);
    // Cart and wishlist beacons are not shop traffic for this counter yet.
    expect(countsAsShopTraffic({ action: "add_to_cart", shopId: SHOP })).toBe(false);
    expect(countsAsShopTraffic({ action: "remove_from_wishlist", shopId: SHOP })).toBe(false);
    expect(countsAsShopTraffic(undefined)).toBe(false);
  });
});
