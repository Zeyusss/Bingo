// The plan the one-time move of a zone's coverage onto places computes, before anything writes.
//
// The script is report-only by default and its whole safety rests on this function: a row with no places
// is planned, a row that already carries them is left alone, and a row whose column holds something this
// code cannot read is declined rather than overwritten. A migration that overwrote an unreadable row
// would be a cut that destroyed whatever a person meant by it, and nobody would find out from a count.
import { planMigration } from "../../scripts/lib/shipping-zone-locations";

const row = (over: Partial<Parameters<typeof planMigration>[0][number]> & { key: string }) => ({
  ownerShopId: null,
  governorateIds: [12, 13],
  locations: null,
  ...over,
});

describe("planning the coverage migration", () => {
  it("plans a row with no places, computed from the ids it carries", () => {
    const plan = planMigration([row({ key: "greater-cairo", governorateIds: [12, 13] })]);

    expect(plan.migrate).toEqual([
      {
        key: "greater-cairo",
        places: [
          { kind: "governorate", code: "12" },
          { kind: "governorate", code: "13" },
        ],
      },
    ]);
    expect(plan.already).toEqual([]);
    expect(plan.unreadable).toEqual([]);
  });

  it("plans nothing for a row that already carries places, which is what makes a second run safe", () => {
    const plan = planMigration([
      row({ key: "greater-cairo", locations: [{ kind: "governorate", code: "12" }] }),
    ]);

    expect(plan.migrate).toEqual([]);
    expect(plan.already).toEqual(["greater-cairo"]);
  });

  it("treats an empty list as migrated, because the fallback zone covers nothing on purpose", () => {
    const plan = planMigration([row({ key: "rest-of-egypt", governorateIds: [], locations: [] })]);

    expect(plan.migrate).toEqual([]);
    expect(plan.already).toEqual(["rest-of-egypt"]);
    expect(plan.unreadable).toEqual([]);
  });

  it("declines a row whose column holds something that is not a list of places", () => {
    const plan = planMigration([
      row({ key: "broken", locations: "12,13" }),
      row({ key: "half-broken", locations: [{ kind: "region", code: "12" }] }),
    ]);

    expect(plan.migrate).toEqual([]);
    expect(plan.already).toEqual([]);
    expect(plan.unreadable.map((entry) => entry.key)).toEqual(["broken", "half-broken"]);
  });

  it("skips a shop's row, which the seller editor migrates rather than this script", () => {
    const plan = planMigration([row({ key: "shop-a-cairo", ownerShopId: "shop-a" })]);

    expect(plan.migrate).toEqual([]);
    expect(plan.shopRows).toEqual(["shop-a-cairo"]);
  });
});
