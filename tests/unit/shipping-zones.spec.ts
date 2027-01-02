// The zone table: six seeds covering the carrier's 27 governorates plus the fallback, and the rules
// that make a zone table usable at all.
//
// The rule that changed when zones became ordered: a governorate in two zones is no longer a fault.
// The first zone covering the address prices it, which is how a narrow zone sits above a wide one.
import { SHIPPING_GOVERNORATES } from "@packages/utils/shipping-promise";
import {
  SHIPPING_ZONE_SEED,
  fallbackZoneOf,
  orderedZones,
  shippingZoneProblems,
  zoneOfPlaces,
} from "@packages/utils/shipping-zones";

const cairo = SHIPPING_GOVERNORATES.find((g) => g.en === "Cairo")!;

describe("the zone seed", () => {
  it("covers every governorate the carrier serves exactly once, plus the fallback", () => {
    expect(shippingZoneProblems(SHIPPING_ZONE_SEED)).toEqual([]);
    const covered = SHIPPING_ZONE_SEED.flatMap((zone) => zone.governorateIds);
    expect(covered).toHaveLength(SHIPPING_GOVERNORATES.length);
    expect(new Set(covered).size).toBe(SHIPPING_GOVERNORATES.length);
  });

  it("leaves every rate unset rather than inventing one", () => {
    // Null is "nobody has set this", zero is "free". A figure in a fixture would be charged to buyers
    // as if an admin had chosen it, which is the one thing a seed must not do with money.
    for (const zone of SHIPPING_ZONE_SEED) {
      for (const method of zone.methods) expect(method.rateValue).toBeNull();
    }
  });

  it("keeps the zone keys unique, so a reseed updates rows instead of adding them", () => {
    expect(new Set(SHIPPING_ZONE_SEED.map((zone) => zone.key)).size).toBe(SHIPPING_ZONE_SEED.length);
  });

  it("gives every zone its own place in the order, and the fallback the last one", () => {
    const positions = SHIPPING_ZONE_SEED.map((zone) => zone.position);
    expect(new Set(positions).size).toBe(positions.length);
    const ordered = orderedZones(SHIPPING_ZONE_SEED);
    expect(ordered[ordered.length - 1].isFallback).toBe(true);
  });

  it("has exactly one fallback, and it covers no governorate of its own", () => {
    const fallbacks = SHIPPING_ZONE_SEED.filter((zone) => zone.isFallback);
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].governorateIds).toEqual([]);
    expect(fallbackZoneOf(SHIPPING_ZONE_SEED)?.key).toBe(fallbacks[0].key);
  });

  it("does not treat a governorate in two zones as a fault, because the order decides", () => {
    const doubled = [
      ...SHIPPING_ZONE_SEED,
      { key: "cairo-centre", name: "Cairo centre", governorateIds: [cairo.id], position: -1, isFallback: false, defaultParcelsDays: null, methods: [] },
    ];
    expect(shippingZoneProblems(doubled)).toEqual([]);
  });

  it("refuses two fallbacks, because an address no zone covers would have two answers", () => {
    const twoFallbacks = [
      ...SHIPPING_ZONE_SEED,
      { key: "elsewhere", name: "Elsewhere", governorateIds: [], position: 99, isFallback: true, defaultParcelsDays: null, methods: [] },
    ];
    const problems = shippingZoneProblems(twoFallbacks);
    expect(problems.some((problem) => problem.includes("fallback"))).toBe(true);
  });

  it("refuses a governorate in no zone when there is no fallback to price it", () => {
    const noFallback = SHIPPING_ZONE_SEED.filter((zone) => !zone.isFallback).map((zone, index) =>
      index === 0 ? { ...zone, governorateIds: zone.governorateIds.slice(1) } : zone,
    );
    const problems = shippingZoneProblems(noFallback);
    expect(problems.some((problem) => problem.includes("in no zone"))).toBe(true);
  });

  it("writes each zone's places from the ids it covers, so the two columns cannot disagree", () => {
    // The seed writes both columns on purpose for one release. Typing them apart would be two lists of
    // one fact, and a row that said different things in each would price by whichever a reader preferred.
    for (const zone of SHIPPING_ZONE_SEED) {
      expect(zone.locations).toEqual(
        zone.governorateIds.map((id) => ({ kind: "governorate", code: String(id) })),
      );
    }
    const fallback = SHIPPING_ZONE_SEED.filter((zone) => zone.isFallback);
    expect(fallback[0].locations).toEqual([]);
  });

  it("finds the zone a place is priced by, first in the order winning", () => {
    const cairoPlace = { kind: "governorate" as const, code: String(cairo.id) };
    expect(zoneOfPlaces(SHIPPING_ZONE_SEED, [cairoPlace])?.key).toBe("greater-cairo");
    expect(zoneOfPlaces(SHIPPING_ZONE_SEED, [{ kind: "governorate", code: "999" }])).toBeNull();
    const narrow = { key: "narrow", name: "Narrow", governorateIds: [cairo.id], position: -1, isFallback: false };
    expect(zoneOfPlaces([...SHIPPING_ZONE_SEED, narrow], [cairoPlace])?.key).toBe("narrow");
  });
});
