// What a destination costs to ship, and the refusals that are different people's work.
//
// A zone is a name, a coverage list and the rates inside it; the FIRST zone covering the address
// prices it, and the first method inside that zone is what is charged. A rate is a flat figure or a
// share of the order's goods after coupon, and either can carry a figure per item and a free-above
// threshold.
import { shippingFeeMinorFor, shippingPriceFor, type ShippingZoneRow } from "../../packages/utils/shipping-price";
import { SHIPPING_GOVERNORATES } from "../../packages/utils/shipping-promise";
import type { ShippingPlace } from "../../packages/utils/shipping-places";

const method = (over: Partial<NonNullable<ShippingZoneRow["methods"]>[number]> = {}) => ({
  name: "Standard delivery",
  position: 0,
  rateType: "flat" as const,
  rateValue: 4500,
  perItemMinor: null,
  freeAboveMinor: null,
  ...over,
});

const zone = (over: Partial<ShippingZoneRow> & { key: string }): ShippingZoneRow => ({
  name: over.key,
  governorateIds: [],
  position: 0,
  isFallback: false,
  defaultParcelsDays: null,
  methods: [method()],
  ...over,
});

const cairo = SHIPPING_GOVERNORATES.find((g) => g.en === "Cairo")!;
const giza = SHIPPING_GOVERNORATES.find((g) => g.en === "Giza")!;
const aswan = SHIPPING_GOVERNORATES.find((g) => g.en === "Aswan")!;

const priced = zone({ key: "cairo", name: "Greater Cairo", governorateIds: [cairo.id, giza.id] });
const unpriced = zone({
  key: "upper",
  name: "Upper Egypt",
  governorateIds: [aswan.id],
  position: 1,
  methods: [method({ rateValue: null })],
});

describe("pricing a destination", () => {
  it("charges the zone's flat figure and names the zone it came from", () => {
    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: [priced, unpriced] });
    expect(price.ok).toBe(true);
    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(4500);
    expect(price.zoneKey).toBe("cairo");
    expect(price.governorateId).toBe(cairo.id);
    expect(price.rateType).toBe("flat");
  });

  it("refuses a zone whose method carries no figure, and names the zone so the fix is visible", () => {
    // A zone that exists with no rate is an admin's fix, not the buyer's mistake. Refusing rather
    // than defaulting is the only option that takes no money from either side: a platform default
    // takes it from the buyer, free shipping takes it from the shop.
    const price = shippingPriceFor({ address: { city: "Aswan" }, zones: [priced, unpriced] });
    expect(price.ok).toBe(false);
    if (price.ok) throw new Error("expected refusal");
    expect(price.reason).toBe("zone_unpriced");
    expect(price.zoneKey).toBe("upper");
    expect(price.governorateEn).toBe("Aswan");
  });

  it("refuses an address it cannot place when there is no fallback, with a different reason", () => {
    // The two refusals must not collapse: this one is the buyer's address, and feeding it into the
    // unpriced-zone count is how a count fed by bad addresses never reaches zero.
    const price = shippingPriceFor({ address: { city: "Nowhereville" }, zones: [priced, unpriced] });
    expect(price.ok).toBe(false);
    if (price.ok) throw new Error("expected refusal");
    expect(price.reason).toBe("destination_unknown");
    expect(price.zoneKey).toBeUndefined();
  });

  it("prices an address no zone covers from the fallback zone", () => {
    // The last resort: with a fallback in the table an unplaceable address is a price rather than a
    // refusal, and the zone that answered is named on the answer.
    const fallback = zone({
      key: "rest-of-egypt",
      name: "Rest of Egypt",
      position: 9,
      isFallback: true,
      methods: [method({ rateValue: 9000 })],
    });
    const price = shippingPriceFor({
      address: { city: "Nowhereville" },
      zones: [priced, unpriced, fallback],
    });
    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(9000);
    expect(price.zoneKey).toBe("rest-of-egypt");
    expect(price.governorateId).toBeUndefined();
  });

  it("refuses a governorate no zone covers when there is no fallback", () => {
    const price = shippingPriceFor({ address: { city: "Aswan" }, zones: [priced] });
    expect(price.ok).toBe(false);
    if (price.ok) throw new Error("expected refusal");
    expect(price.reason).toBe("zone_unpriced");
    expect(price.governorateEn).toBe("Aswan");
  });

  it("lets the earlier zone win when two cover the same governorate", () => {
    // Overlap is how an exception is expressed: a narrow zone above a wide one. The order is the
    // rule, so a table with both rows answers with the first - never with a blend and never with
    // whichever row the database happened to return first.
    const wide = zone({ key: "egypt", name: "All Egypt", governorateIds: [cairo.id], position: 1, methods: [method({ rateValue: 9900 })] });
    const narrow = zone({ key: "cairo-centre", name: "Cairo centre", governorateIds: [cairo.id], position: 0, methods: [method({ rateValue: 3000 })] });
    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: [wide, narrow] });
    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(3000);
    expect(price.zoneKey).toBe("cairo-centre");
  });

  it("charges a percentage of the order's goods after coupon", () => {
    const shop = [zone({ key: "cairo", governorateIds: [cairo.id], methods: [method({ rateType: "percent", rateValue: 500 })] })];
    // 5% of 100.00 EGP is 5.00 EGP, and the base is the goods figure: a percentage of a total that
    // carried the percentage would never settle.
    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: shop, goodsMinor: 10_000 });
    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(500);
    expect(price.rateType).toBe("percent");
  });

  it("charges a figure per item on the units ordered, on top of either shape", () => {
    const flat = shippingFeeMinorFor({ rateType: "flat", rateValue: 2000, perItemMinor: 300 }, { goodsMinor: 0, itemCount: 3 });
    const percent = shippingFeeMinorFor({ rateType: "percent", rateValue: 1000, perItemMinor: 300 }, { goodsMinor: 10_000, itemCount: 2 });
    expect(flat).toBe(2900);
    // 10% of 100.00 is 10.00, plus two items at 3.00.
    expect(percent).toBe(1600);
  });

  it("ships free at the threshold and charges the rate one piaster below it", () => {
    const rate = { rateType: "flat" as const, rateValue: 4500, perItemMinor: null, freeAboveMinor: 20_000 };
    expect(shippingFeeMinorFor(rate, { goodsMinor: 20_000, itemCount: 1 })).toBe(0);
    expect(shippingFeeMinorFor(rate, { goodsMinor: 19_999, itemCount: 1 })).toBe(4500);
    // And the answer says the threshold did it, rather than a rate that happens to be zero.
    const shop = [zone({ key: "cairo", governorateIds: [cairo.id], methods: [method({ freeAboveMinor: 20_000 })] })];
    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: shop, goodsMinor: 25_000 });
    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(0);
    expect(price.freeShipping).toBe(true);
  });

  it("answers no fee for a rate nobody set", () => {
    expect(shippingFeeMinorFor({ rateType: "flat", rateValue: null }, { goodsMinor: 100, itemCount: 1 })).toBeNull();
  });

  it("answers the promise from the pair when both ends are known", () => {
    const price = shippingPriceFor({
      address: { city: "Aswan" },
      zones: [priced, zone({ key: "upper", governorateIds: [aswan.id], methods: [method({ rateValue: 7000 })] })],
      fromGovernorateId: cairo.id,
    });
    if (!price.ok) throw new Error("expected priced");
    expect(price.promise.source).toBe("pair");
    expect(price.promise.service).toBe("parcels");
  });

  it("lets an admin's override beat the table, and says the answer was an override", () => {
    const price = shippingPriceFor({
      address: { city: "Aswan" },
      zones: [zone({ key: "upper", governorateIds: [aswan.id], methods: [method({ rateValue: 7000 })] })],
      fromGovernorateId: cairo.id,
      overrides: { [`${cairo.id}->${aswan.id}`]: 2 },
    });
    if (!price.ok) throw new Error("expected priced");
    expect(price.promise).toEqual({ days: 2, service: "parcels", source: "override" });
  });

  it("records the source when a shop has no governorate, rather than guessing a pair", () => {
    const price = shippingPriceFor({
      address: { city: "Aswan" },
      zones: [zone({ key: "upper", governorateIds: [aswan.id], defaultParcelsDays: 6 })],
    });
    if (!price.ok) throw new Error("expected priced");
    expect(price.promise).toEqual({ days: 6, service: "parcels", source: "zone_default" });
  });

  it("returns the figure as a value, so a later zone edit cannot re-price an order", () => {
    // The order keeps what it was placed at because the number is copied onto it. This pins the
    // shape that makes that possible: what comes back is a plain value, not a live view of the row.
    const shop = [zone({ key: "cairo", governorateIds: [cairo.id] })];
    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: shop });
    if (!price.ok) throw new Error("expected priced");
    shop[0].methods![0].rateValue = 9999;
    expect(price.feeMinor).toBe(4500);
  });
});

describe("coverage that moved from the carrier's ids onto places", () => {
  const cairoPlace: ShippingPlace = { kind: "governorate", code: String(cairo.id) };

  it("prices a migrated row exactly as the row it was migrated from", () => {
    // The migration's whole promise: the same coverage written the new way is the same price, the same
    // zone and the same governorate. A migration that moved a figure would change what buyers are
    // charged in a cut that is supposed to change nothing.
    const before = zone({ key: "greater-cairo", governorateIds: [cairo.id, giza.id] });
    const after = zone({
      key: "greater-cairo",
      governorateIds: [],
      locations: [cairoPlace, { kind: "governorate", code: String(giza.id) }],
    });

    const pricedBefore = shippingPriceFor({ address: { city: "Cairo" }, zones: [before] });
    const pricedAfter = shippingPriceFor({ address: { city: "Cairo" }, zones: [after] });

    expect(pricedAfter).toEqual(pricedBefore);
  });

  it("still prices a row that carries only the carrier's ids", () => {
    // The fallback read, for the rows the migration has not reached: without it a row written before
    // places existed would price nothing, and every buyer of it would land on the fallback.
    const legacy = zone({ key: "delta", governorateIds: [cairo.id], methods: [method({ rateValue: 7000 })] });

    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: [legacy] });

    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(7000);
    expect(price.zoneKey).toBe("delta");
    expect(price.governorateId).toBe(cairo.id);
  });

  it("treats a present empty list as covering nothing, rather than as the ids beside it", () => {
    // The state the migration rests on, priced: a zone whose places are empty covers nothing even when
    // its old column still lists a governorate, so the address falls through to the fallback below it.
    const emptied = zone({
      key: "cairo-centre",
      governorateIds: [cairo.id],
      locations: [],
      position: 0,
      methods: [method({ rateValue: 3000 })],
    });
    const fallback = zone({
      key: "rest-of-egypt",
      governorateIds: [],
      position: 1,
      isFallback: true,
      methods: [method({ rateValue: 9000 })],
    });

    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: [emptied, fallback] });

    if (!price.ok) throw new Error("expected priced");
    expect(price.zoneKey).toBe("rest-of-egypt");
    expect(price.feeMinor).toBe(9000);
  });

  it("lets a zone that covers a place price an address that names it", () => {
    // The positive half of the case above: the same zone, with the place written in, answers.
    const covering = zone({
      key: "cairo-centre",
      governorateIds: [],
      locations: [cairoPlace],
      methods: [method({ rateValue: 3000 })],
    });

    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: [covering] });

    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(3000);
  });
});
