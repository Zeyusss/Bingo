// The admin shipping screen's audit payload, and the one question it used to answer twice.
//
// Two readings of "ambiguous" were in play: the governorates more than one zone prices - which is
// what this file's own comment, the pull body and the card's type all said - and the keys of zones
// whose governorate list is empty, which is what the route computed. Both were wrong in the same
// way: the field was read by nothing. The card renders `problems`, and `shippingZoneProblems`
// already says "governorate N is in two zones (...) so its price is ambiguous" in the words the
// write path refuses with.
//
// So the field is gone rather than computed a second way, and this case holds that: the answer to
// "is any governorate priced twice" is `problems`, and a per-zone list of keys cannot come back - in
// either reading - without this file going red. The empty zone in the fixture is there because it is
// the state the old computation mistook for ambiguity: it prices nothing, and the governorates it
// leaves out are reported where they belong, as unzoned.
//
// The second thing this file holds is the shape the card needs to tell its states apart: how many
// zone rows exist at all, and the price of a row that has none. Both were missing, and the screen
// paid for it - with no rows it printed "every zone has a price" above 27 unzoned governorates, and
// after seeding every row read "NaN EGP" because an unpriced row carried no price field at all.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shipping_zones: { findMany: jest.fn() },
    shipping_pair_overrides: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getShippingZoneAudit } from "../../apps/admin-service/src/controllers/admin/shipping-zones";
import { SHIPPING_GOVERNORATES } from "@packages/utils/shipping-promise";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const readAudit = async () => {
  const res = makeRes();
  await getShippingZoneAudit({} as any, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(200);
  return res.json.mock.calls[0][0];
};

describe("the shipping zone audit", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.shipping_pair_overrides.findMany.mockResolvedValue([]);
  });

  it("reports a governorate two zones price in `problems`, and carries no per-zone list of keys", async () => {
    const doubled = SHIPPING_GOVERNORATES[0].id;
    db.shipping_zones.findMany.mockResolvedValue([
      // Two zones price the same governorate: the ambiguous figure.
      { key: "delta", name: "Delta", governorateIds: [doubled], priceMinor: 5_000, defaultParcelsDays: 3 },
      { key: "delta-north", name: "Delta North", governorateIds: [doubled], priceMinor: 6_000, defaultParcelsDays: 2 },
      // A zone that prices nothing. This is the state the old computation reported as ambiguity, so
      // it stands in the fixture: the answer must not move to it.
      { key: "empty", name: "Empty", governorateIds: [], priceMinor: 5_000, defaultParcelsDays: 3 },
    ]);

    const payload = await readAudit();

    // The ambiguity answer is the sentence, in the words the write path refuses with...
    expect(payload.problems.some((problem: string) => problem.includes("so its price is ambiguous"))).toBe(true);
    // ...and there is no second answer beside it. A list of zone keys here was the field the two
    // readings disagreed about, and nothing rendered it: it cannot come back, either way.
    expect(payload).not.toHaveProperty("ambiguousGovernorates");
    expect(Object.keys(payload)).not.toContain("ambiguousGovernorates");
  });

  it("counts the zone rows, so the screen can tell an empty table from a finished one", async () => {
    // Zero rows is its own state: nothing has been created yet. It has no unpriced zone AND every
    // governorate unzoned, which is also what a finished table with holes looks like from the two
    // lists alone - so the count is what separates them.
    db.shipping_zones.findMany.mockResolvedValue([]);
    const empty = await readAudit();
    expect(empty.zoneCount).toBe(0);
    expect(empty.unpricedZones).toEqual([]);
    expect(empty.unzonedGovernorates.length).toBe(SHIPPING_GOVERNORATES.length);

    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [SHIPPING_GOVERNORATES[0].id], priceMinor: 7_500, defaultParcelsDays: 3 },
      { key: "delta", name: "Delta", governorateIds: [SHIPPING_GOVERNORATES[1].id], priceMinor: null, defaultParcelsDays: 3 },
    ]);
    const seeded = await readAudit();
    expect(seeded.zoneCount).toBe(2);
  });

  it("carries the price of an unpriced zone as null rather than leaving the field out", async () => {
    // The card decides a row is priced by asking whether its price is a number. A payload that
    // omitted the field made `undefined === null` false, so the row took the priced branch and
    // printed "NaN EGP" with the input showing "undefined".
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [SHIPPING_GOVERNORATES[0].id], priceMinor: null, defaultParcelsDays: 3 },
    ]);

    const payload = await readAudit();

    expect(payload.unpricedZones).toHaveLength(1);
    expect(payload.unpricedZones[0]).toEqual({ key: "greater-cairo", name: "Greater Cairo", priceMinor: null });
    expect(Object.prototype.hasOwnProperty.call(payload.unpricedZones[0], "priceMinor")).toBe(true);
  });

  it("still reports the governorates an empty zone leaves out, as unzoned", async () => {
    // Dropping the field must not drop the coverage answer with it. A zone whose list is empty is a
    // hole in the table, and the holes are the list this screen exists to show.
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "delta", name: "Delta", governorateIds: [SHIPPING_GOVERNORATES[0].id], priceMinor: 5_000, defaultParcelsDays: 3 },
      { key: "empty", name: "Empty", governorateIds: [], priceMinor: 5_000, defaultParcelsDays: 3 },
    ]);

    const payload = await readAudit();

    const unzonedIds = payload.unzonedGovernorates.map((row: { id: number }) => row.id);
    expect(unzonedIds).toContain(SHIPPING_GOVERNORATES[1].id);
    expect(unzonedIds).not.toContain(SHIPPING_GOVERNORATES[0].id);
    expect(payload.unzonedGovernorates.length).toBe(SHIPPING_GOVERNORATES.length - 1);
  });
});
