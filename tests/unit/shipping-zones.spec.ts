// The zone table: five seeds covering the carrier's 27 governorates, and the two rules that make a
// zone table usable at all.
import { SHIPPING_GOVERNORATES } from "@packages/utils/shipping-promise";
import {
  SHIPPING_ZONE_SEED,
  shippingZoneProblems,
  zoneOfGovernorate,
} from "@packages/utils/shipping-zones";

describe("the zone seed", () => {
  it("puts every governorate the carrier serves in exactly one zone", () => {
    expect(shippingZoneProblems(SHIPPING_ZONE_SEED)).toEqual([]);
    const covered = SHIPPING_ZONE_SEED.flatMap((zone) => zone.governorateIds);
    expect(covered).toHaveLength(SHIPPING_GOVERNORATES.length);
  });

  it("leaves every price unset rather than inventing one", () => {
    // Null is "nobody has set this", zero is "free". A price in a fixture would be charged to
    // buyers as if an admin had chosen it, which is the one thing a seed must not do with money.
    for (const zone of SHIPPING_ZONE_SEED) expect(zone.priceMinor).toBeNull();
  });

  it("keeps the zone keys unique, so a reseed updates rows instead of adding them", () => {
    expect(new Set(SHIPPING_ZONE_SEED.map((zone) => zone.key)).size).toBe(SHIPPING_ZONE_SEED.length);
  });

  it("refuses a governorate in two zones, because its price would be ambiguous", () => {
    const doubled = [
      ...SHIPPING_ZONE_SEED,
      { name: "Second Cairo", governorateIds: [SHIPPING_GOVERNORATES[0].id] },
    ];
    const problems = shippingZoneProblems(doubled);
    expect(problems.some((p) => p.includes("two zones"))).toBe(true);
  });

  it("refuses a governorate in no zone, because a checkout could not price it", () => {
    const thin = SHIPPING_ZONE_SEED.map((zone, index) =>
      index === 0 ? { ...zone, governorateIds: zone.governorateIds.slice(1) } : zone,
    );
    const problems = shippingZoneProblems(thin);
    expect(problems.some((p) => p.includes("in no zone"))).toBe(true);
  });

  it("finds the zone a governorate is priced by", () => {
    const cairo = SHIPPING_GOVERNORATES.find((g) => g.en === "Cairo")!;
    expect(zoneOfGovernorate(SHIPPING_ZONE_SEED, cairo.id)?.key).toBe("greater-cairo");
    expect(zoneOfGovernorate(SHIPPING_ZONE_SEED, 999)).toBeNull();
  });
});
