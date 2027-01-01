// What we promise about delivery time, and where the promise came from.
//
// The table is Egypt Post's published delivery-days grid, committed as data (fixture built by
// scripts/build-shipping-pairs.mjs from the carrier's long-form CSV). These cases are about the
// resolution on top of it: pair beats zone default, override beats pair, and the four pairs the
// carrier does not publish fall back to the zone's default with the source saying so.
import {
  PROMISED_SERVICE,
  SHIPPING_GOVERNORATES,
  ZONE_DEFAULT_PARCELS_DAYS,
  deliveryPromiseFor,
  missingPairDays,
  pairDaysFor,
} from "@packages/utils/shipping-promise";

const idOf = (en: string) => {
  const found = SHIPPING_GOVERNORATES.find((g) => g.en === en);
  if (!found) throw new Error(`no governorate ${en}`);
  return found.id;
};

describe("the carrier's table", () => {
  it("carries all 27 governorates, once each", () => {
    expect(SHIPPING_GOVERNORATES).toHaveLength(27);
    expect(new Set(SHIPPING_GOVERNORATES.map((g) => g.id)).size).toBe(27);
    expect(new Set(SHIPPING_GOVERNORATES.map((g) => g.en)).size).toBe(27);
  });

  it("is missing exactly the four pairs measured in the published table", () => {
    // Not "about four": the holes are the reason the zone default is a live field rather than a
    // guard, so they are named. Two symmetric pairs, four directed rows.
    const missing = missingPairDays()
      .map((row) => `${row.from}->${row.to}`)
      .sort();
    expect(missing).toEqual(
      [
        `${idOf("Matrouh")}->${idOf("South Sinai")}`,
        `${idOf("Aswan")}->${idOf("North Sinai")}`,
        `${idOf("North Sinai")}->${idOf("Aswan")}`,
        `${idOf("South Sinai")}->${idOf("Matrouh")}`,
      ].sort(),
    );
  });

  it("does not collapse into zones: two pairs from Cairo differ by a day", () => {
    // The argument against a per-zone figure for time. Both are single figures in the table and
    // both are 4 or 3, so a band would have to pick one and be wrong about the other.
    expect(pairDaysFor(idOf("Cairo"), idOf("Aswan"))?.parcels).toBe(4);
    expect(pairDaysFor(idOf("Red Sea"), idOf("Aswan"))?.parcels).toBe(3);
  });

  it("is symmetric on the ordinary-parcel figure, so direction does not change the promise", () => {
    for (const from of SHIPPING_GOVERNORATES) {
      for (const to of SHIPPING_GOVERNORATES) {
        const a = pairDaysFor(from.id, to.id);
        const b = pairDaysFor(to.id, from.id);
        if (!a || !b) continue;
        expect([from.en, to.en, a.parcels]).toEqual([from.en, to.en, b.parcels]);
      }
    }
  });

  it("publishes express a day faster than parcels wherever it publishes it at all", () => {
    for (const from of SHIPPING_GOVERNORATES) {
      for (const to of SHIPPING_GOVERNORATES) {
        const pair = pairDaysFor(from.id, to.id);
        if (!pair) continue;
        expect([from.en, to.en, pair.express]).toEqual([from.en, to.en, pair.parcels - 1]);
      }
    }
  });
});

describe("the promise", () => {
  it("takes the pair's own figure where the table has one", () => {
    const promise = deliveryPromiseFor({ from: idOf("Cairo"), to: idOf("Aswan") });
    expect(promise).toEqual({ days: 4, service: PROMISED_SERVICE, source: "pair" });
  });

  it("promises ordinary parcels, never the express figure", () => {
    // Express is a different product at a different price. Promising its days while charging a
    // parcels price is a promise we would break, so the service level rides with the days.
    const promise = deliveryPromiseFor({ from: idOf("Cairo"), to: idOf("Giza") });
    expect(promise.days).toBe(pairDaysFor(idOf("Cairo"), idOf("Giza"))?.parcels);
    expect(promise.service).toBe("parcels");
    expect(promise.days).not.toBe(pairDaysFor(idOf("Cairo"), idOf("Giza"))?.express);
  });

  it("falls back to the zone's default on a pair the table does not answer, and says so", () => {
    const promise = deliveryPromiseFor({
      from: idOf("Matrouh"),
      to: idOf("South Sinai"),
      zoneDefaultDays: 6,
    });
    expect(promise).toEqual({ days: 6, service: PROMISED_SERVICE, source: "zone_default" });
  });

  it("seeds that fallback to the longest figure the carrier publishes, not an average", () => {
    // A fallback that guesses short is a promise we break, and the buyer hears about it from a
    // late parcel. The seed is the worst case in the table.
    expect(ZONE_DEFAULT_PARCELS_DAYS).toBe(5);
    const promise = deliveryPromiseFor({ from: idOf("Matrouh"), to: idOf("South Sinai") });
    expect(promise.days).toBe(5);
    expect(promise.source).toBe("zone_default");
  });

  it("lets an admin's override beat the table, and records that it did", () => {
    // The table is a carrier's published figure; our promise may be stricter. Whichever answered is
    // on the promise, because a promise with no provenance is one nobody can audit.
    const promise = deliveryPromiseFor({
      from: idOf("Cairo"),
      to: idOf("Aswan"),
      overrideDays: 3,
    });
    expect(promise).toEqual({ days: 3, service: PROMISED_SERVICE, source: "override" });
  });

  it("ignores an override that is not a positive number of days", () => {
    for (const overrideDays of [null, 0, -2, Number.NaN]) {
      const promise = deliveryPromiseFor({ from: idOf("Cairo"), to: idOf("Aswan"), overrideDays });
      expect(promise.source).toBe("pair");
      expect(promise.days).toBe(4);
    }
  });
});
