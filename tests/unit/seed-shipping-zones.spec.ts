// The deploy step that makes a fresh environment sellable.
//
// A fresh database has no shipping zone rows, and `shippingPriceFor` answers an empty table with
// `zone_unpriced` - so every checkout refuses and the buyer is told an administrator has not set the
// price. The admin screen can create the rows, but it leaves every rate null on purpose and needs an
// admin to exist first. This script is the missing step: it creates the platform's six zones and
// prices them, and the cases here are about the two things a deploy step must never do - touch a
// shop's own table, or overwrite a figure somebody set.
// The script imports the shared client for its CLI entry; a case drives the exported function with a
// stand-in, so the real client is never constructed.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { shippingFeeMinorFor } from "@packages/utils/shipping-price";
import { SHIPPING_ZONE_DEFAULT_RATES, SHIPPING_ZONE_SEED } from "@packages/utils/shipping-zones";
import { seedShippingZones } from "../../scripts/seed-shipping-zones";

const platformZones = (rows: any[] = []) => ({
  findMany: jest.fn(async () => rows),
  create: jest.fn(async (args: any) => args?.data ?? {}),
});

const makeDb = (zones: any[] = [], methods: any[] = []) => ({
  shipping_zones: platformZones(zones),
  shipping_zone_methods: {
    findMany: jest.fn(async () => methods),
    create: jest.fn(async (args: any) => args?.data ?? {}),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
});

describe("seeding the platform's delivery table", () => {
  it("creates the six zones and prices every one of them on a fresh table", async () => {
    const db = makeDb();

    const plan = await seedShippingZones(db);

    expect(plan.created).toEqual(SHIPPING_ZONE_SEED.map((zone) => zone.key));
    expect(plan.priced).toEqual([]);
    expect(db.shipping_zones.create).toHaveBeenCalledTimes(SHIPPING_ZONE_SEED.length);
    expect(db.shipping_zone_methods.create).toHaveBeenCalledTimes(SHIPPING_ZONE_SEED.length);
    // Every created method carries a figure: an environment seeded unpriced refuses every checkout,
    // which is the defect this step exists to close.
    for (const call of db.shipping_zone_methods.create.mock.calls) {
      expect(typeof (call as any[])[0].data.rateValue).toBe("number");
      expect((call as any[])[0].data.rateValue).toBeGreaterThan(0);
    }
  });

  it("prices a zone whose rate is null, and leaves a figure somebody set", async () => {
    // Half-priced: three zones carry a rate, three do not. Only the three null ones move.
    const zones = SHIPPING_ZONE_SEED.map((zone) => ({ key: zone.key }));
    const methods = SHIPPING_ZONE_SEED.map((zone, index) => ({
      id: `m-${zone.key}`,
      zoneKey: zone.key,
      position: 0,
      rateValue: index < 3 ? 9999 : null,
    }));
    const db = makeDb(zones, methods);

    const plan = await seedShippingZones(db);

    expect(plan.kept).toHaveLength(SHIPPING_ZONE_SEED.length);
    expect(plan.alreadyPriced).toEqual(SHIPPING_ZONE_SEED.slice(0, 3).map((zone) => zone.key));
    expect(plan.priced).toEqual(SHIPPING_ZONE_SEED.slice(3).map((zone) => zone.key));
    expect(db.shipping_zones.create).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.create).not.toHaveBeenCalled();
    // The update is pinned to a null rate, which is what makes a second run a no-op.
    expect(db.shipping_zone_methods.updateMany).toHaveBeenCalledTimes(3);
    for (const call of db.shipping_zone_methods.updateMany.mock.calls) {
      expect((call as any[])[0].where.rateValue).toBeNull();
      expect((call as any[])[0].where.id).toMatch(/^m-/);
    }
  });

  it("writes nothing at all on a table that is already priced", async () => {
    const zones = SHIPPING_ZONE_SEED.map((zone) => ({ key: zone.key }));
    const methods = SHIPPING_ZONE_SEED.map((zone) => ({
      id: `m-${zone.key}`,
      zoneKey: zone.key,
      position: 0,
      rateValue: 4500,
    }));
    const db = makeDb(zones, methods);

    const plan = await seedShippingZones(db);

    expect(plan.priced).toEqual([]);
    expect(plan.alreadyPriced).toHaveLength(SHIPPING_ZONE_SEED.length);
    expect(db.shipping_zones.create).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.create).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.updateMany).not.toHaveBeenCalled();
  });

  it("never reaches a shop's own table", async () => {
    // The platform read is scoped, and the only writes are the seed's keys with `ownerShopId: null`
    // on the row. A deploy that priced a seller's own zone would override the seller's decision.
    const db = makeDb();

    await seedShippingZones(db);

    expect(db.shipping_zones.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ownerShopId: null } }),
    );
    for (const call of db.shipping_zones.create.mock.calls) {
      expect((call as any[])[0].data.ownerShopId).toBeNull();
    }
  });

  it("writes nothing on a dry run, and still says what it would do", async () => {
    const db = makeDb();

    const plan = await seedShippingZones(db, { dryRun: true });

    expect(plan.created).toHaveLength(SHIPPING_ZONE_SEED.length);
    expect(db.shipping_zones.create).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.create).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.updateMany).not.toHaveBeenCalled();
  });

  it("prices the percentage zone as a share of the order, not as 250 piastres", async () => {
    // The case that cannot pass by agreeing with itself: the fee comes from `shippingFeeMinorFor`, the
    // function checkout charges from, fed the method the script would write.
    const db = makeDb();

    await seedShippingZones(db);

    const frontier = db.shipping_zone_methods.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.zoneKey === "frontier-and-coast");
    expect(frontier.rateType).toBe("percent");

    // 1,000 EGP of goods, two units, at 2.50%: 25.00 EGP. A constant that could only hold a number
    // would have priced this zone at 2.50 EGP instead.
    expect(
      shippingFeeMinorFor(
        { rateType: frontier.rateType, rateValue: frontier.rateValue, perItemMinor: frontier.perItemMinor, freeAboveMinor: frontier.freeAboveMinor },
        { goodsMinor: 100_000, itemCount: 2 },
      ),
    ).toBe(2500);

    // And the flat zones charge their figure whatever the goods are worth.
    const cairo = db.shipping_zone_methods.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.zoneKey === "greater-cairo");
    expect(
      shippingFeeMinorFor(
        { rateType: cairo.rateType, rateValue: cairo.rateValue, perItemMinor: cairo.perItemMinor, freeAboveMinor: cairo.freeAboveMinor },
        { goodsMinor: 100_000, itemCount: 2 },
      ),
    ).toBe(SHIPPING_ZONE_DEFAULT_RATES["greater-cairo"].rateValue);
  });

  it("stops rather than seeding a zone it has no default price for", async () => {
    // A seed row without a default is a zone a fresh environment would create unpriced - the state
    // this step exists to prevent - so it is a refusal, not a skip.
    const seedKeys = SHIPPING_ZONE_SEED.map((zone) => zone.key);
    expect(seedKeys.every((key) => SHIPPING_ZONE_DEFAULT_RATES[key])).toBe(true);
    expect(Object.keys(SHIPPING_ZONE_DEFAULT_RATES).sort()).toEqual([...seedKeys].sort());
  });
});
