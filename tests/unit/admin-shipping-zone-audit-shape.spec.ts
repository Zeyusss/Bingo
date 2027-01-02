// The admin shipping screen's audit payload.
//
// The screen edits the zone list, so the read has to carry the list it edits: every zone in the order
// it is tried, with the rate its first method charges. Two things this file holds:
//
//  - a zone is priced when its FIRST method carries a figure, because that is the method checkout
//    charges. A second method priced while the first is not is still a zone nobody can buy from, and
//    reading "any method is priced" would report it as fine.
//  - overlap between zones is not a fault any more. Zones are tried in order and the first one
//    covering the address wins, so the audit must not report a narrow zone above a wide one as a
//    broken table.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shipping_zones: { findMany: jest.fn() },
    shipping_zone_methods: { findMany: jest.fn() },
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
    db.shipping_zone_methods.findMany.mockResolvedValue([]);
  });

  it("carries every zone in the order it is tried, with the rate its first method charges", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      // Read out of order on purpose: the payload's order is the table's rule, not the query's.
      { key: "delta", name: "Delta", governorateIds: [SHIPPING_GOVERNORATES[1].id], position: 1, isFallback: false, defaultParcelsDays: null },
      { key: "greater-cairo", name: "Greater Cairo", governorateIds: [SHIPPING_GOVERNORATES[0].id], position: 0, isFallback: false, defaultParcelsDays: null },
    ]);
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
      { zoneKey: "delta", name: "Standard delivery", position: 0, rateType: "percent", rateValue: 500, perItemMinor: 300, freeAboveMinor: 20_000 },
    ]);

    const audit = await readAudit();

    expect(audit.zones.map((zone: any) => zone.key)).toEqual(["greater-cairo", "delta"]);
    expect(audit.zones[0].rate).toEqual({
      name: "Standard delivery",
      rateType: "flat",
      rateValue: 4500,
      perItemMinor: null,
      freeAboveMinor: null,
    });
    expect(audit.zones[1].rate.rateType).toBe("percent");
    expect(audit.zones[1].rate.freeAboveMinor).toBe(20_000);
    expect(audit.unpricedZoneCount).toBe(0);
    expect(audit.zoneCount).toBe(2);
  });

  it("counts a zone whose first method has no figure as unpriced, even when a later method is priced", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "delta", name: "Delta", governorateIds: [SHIPPING_GOVERNORATES[1].id], position: 0, isFallback: false, defaultParcelsDays: null },
    ]);
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "delta", name: "Standard delivery", position: 0, rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null },
      { zoneKey: "delta", name: "Express", position: 1, rateType: "flat", rateValue: 9000, perItemMinor: null, freeAboveMinor: null },
    ]);

    const audit = await readAudit();

    expect(audit.unpricedZoneCount).toBe(1);
    expect(audit.zones[0].priced).toBe(false);
    expect(audit.zones[0].methodCount).toBe(2);
  });

  it("reports an empty table as empty rather than as a table with nothing wrong", async () => {
    db.shipping_zones.findMany.mockResolvedValue([]);

    const audit = await readAudit();

    expect(audit.zoneCount).toBe(0);
    expect(audit.hasFallback).toBe(false);
    expect(audit.zones).toEqual([]);
    // Every governorate is unzoned on a fresh table, and that is what the screen's "create the rows"
    // state is read from - the count alone cannot tell an empty table from a finished one.
    expect(audit.unzonedGovernorates).toHaveLength(SHIPPING_GOVERNORATES.length);
  });

  it("does not report a governorate covered twice as a problem, and lists the uncovered ones", async () => {
    const doubled = SHIPPING_GOVERNORATES[0].id;
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "delta", name: "Delta", governorateIds: [doubled], position: 0, isFallback: false, defaultParcelsDays: null },
      { key: "delta-north", name: "Delta North", governorateIds: [doubled], position: 1, isFallback: false, defaultParcelsDays: null },
      // The fallback, so the governorates neither zone covers are priced rather than reported as a
      // hole: this case is about overlap, and an uncovered table would answer for a different reason.
      { key: "rest-of-egypt", name: "Rest of Egypt", governorateIds: [], position: 2, isFallback: true, defaultParcelsDays: null },
    ]);

    const audit = await readAudit();

    expect(audit.problems).toEqual([]);
    expect(audit.unzonedGovernorates.length).toBe(SHIPPING_GOVERNORATES.length - 1);
    // The uncovered governorates travel as rows, not as one sentence each: the screen writes the
    // sentence and prints the count, so a table nobody has touched does not read as twenty-seven lines.
    expect(audit.problems.some((problem: string) => problem.includes("is in no zone"))).toBe(false);
  });

  it("reports two fallback zones in `problems`, because one address would have two answers", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "rest-of-egypt", name: "Rest of Egypt", governorateIds: [], position: 0, isFallback: true, defaultParcelsDays: null },
      { key: "elsewhere", name: "Elsewhere", governorateIds: [], position: 1, isFallback: true, defaultParcelsDays: null },
    ]);

    const audit = await readAudit();

    expect(audit.problems.some((problem: string) => problem.includes("fallback"))).toBe(true);
    expect(audit.hasFallback).toBe(true);
  });

  it("offers the carrier's governorate list, so the screen can pick coverage without the pair table", async () => {
    db.shipping_zones.findMany.mockResolvedValue([]);

    const audit = await readAudit();

    expect(audit.governorates).toHaveLength(SHIPPING_GOVERNORATES.length);
    expect(audit.governorates[0]).toEqual({
      id: SHIPPING_GOVERNORATES[0].id,
      name: SHIPPING_GOVERNORATES[0].en,
      nameAr: SHIPPING_GOVERNORATES[0].ar,
    });
  });
});
