import { shippingPriceFor, type ShippingZoneRow } from "../../packages/utils/shipping-price";
import { SHIPPING_GOVERNORATES } from "../../packages/utils/shipping-promise";

const zone = (over: Partial<ShippingZoneRow> & { key: string }): ShippingZoneRow => ({
  name: over.key,
  governorateIds: [],
  priceMinor: 5000,
  defaultParcelsDays: null,
  ...over,
});

const cairo = SHIPPING_GOVERNORATES.find((g) => g.en === "Cairo")!;
const giza = SHIPPING_GOVERNORATES.find((g) => g.en === "Giza")!;
const aswan = SHIPPING_GOVERNORATES.find((g) => g.en === "Aswan")!;

const priced = zone({ key: "cairo", name: "Greater Cairo", governorateIds: [cairo.id, giza.id], priceMinor: 4500 });
const unpriced = zone({ key: "upper", name: "Upper Egypt", governorateIds: [aswan.id], priceMinor: null });

describe("pricing a destination", () => {
  it("charges the zone's figure and names the zone it came from", () => {
    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: [priced, unpriced] });
    expect(price.ok).toBe(true);
    if (!price.ok) throw new Error("expected priced");
    expect(price.feeMinor).toBe(4500);
    expect(price.zoneKey).toBe("cairo");
    expect(price.governorateId).toBe(cairo.id);
  });

  it("refuses an unpriced zone, and names the zone so the fix is visible", () => {
    // A zone that exists with no price is an admin's fix, not the buyer's mistake. Refusing rather
    // than defaulting is the only option that takes no money from either side: a platform default
    // takes it from the buyer, free shipping takes it from the shop.
    const price = shippingPriceFor({ address: { city: "Aswan" }, zones: [priced, unpriced] });
    expect(price.ok).toBe(false);
    if (price.ok) throw new Error("expected refusal");
    expect(price.reason).toBe("zone_unpriced");
    expect(price.zoneKey).toBe("upper");
    expect(price.governorateEn).toBe("Aswan");
  });

  it("refuses an address it cannot place in a zone, with a different reason", () => {
    // The two refusals must not collapse: this one is the buyer's address, and feeding it into the
    // unpriced-zone count is how a count fed by bad addresses never reaches zero.
    const price = shippingPriceFor({ address: { city: "Nowhereville" }, zones: [priced, unpriced] });
    expect(price.ok).toBe(false);
    if (price.ok) throw new Error("expected refusal");
    expect(price.reason).toBe("destination_unknown");
    expect(price.zoneKey).toBeUndefined();
  });

  it("refuses a destination whose governorate no zone prices", () => {
    const price = shippingPriceFor({ address: { city: "Aswan" }, zones: [priced] });
    expect(price.ok).toBe(false);
    if (price.ok) throw new Error("expected refusal");
    expect(price.reason).toBe("zone_unpriced");
    expect(price.governorateEn).toBe("Aswan");
  });

  it("prices one destination while the shop's other zones stay unset", () => {
    // Per destination, not per shop: a shop with one unpriced zone keeps selling to the others.
    const shop = [priced, unpriced];
    expect(shippingPriceFor({ address: { city: "Giza" }, zones: shop }).ok).toBe(true);
    expect(shippingPriceFor({ address: { city: "Aswan" }, zones: shop }).ok).toBe(false);
  });

  it("answers the promise from the pair when both ends are known", () => {
    const price = shippingPriceFor({
      address: { city: "Aswan" },
      zones: [priced, zone({ key: "upper", governorateIds: [aswan.id], priceMinor: 7000 })],
      fromGovernorateId: cairo.id,
    });
    if (!price.ok) throw new Error("expected priced");
    expect(price.promise.source).toBe("pair");
    expect(price.promise.service).toBe("parcels");
  });

  it("lets an admin's override beat the table, and says the answer was an override", () => {
    const price = shippingPriceFor({
      address: { city: "Aswan" },
      zones: [zone({ key: "upper", governorateIds: [aswan.id], priceMinor: 7000 })],
      fromGovernorateId: cairo.id,
      overrides: { [`${cairo.id}->${aswan.id}`]: 2 },
    });
    if (!price.ok) throw new Error("expected priced");
    expect(price.promise).toEqual({ days: 2, service: "parcels", source: "override" });
  });

  it("records the source when a shop has no governorate, rather than guessing a pair", () => {
    const price = shippingPriceFor({
      address: { city: "Aswan" },
      zones: [zone({ key: "upper", governorateIds: [aswan.id], priceMinor: 7000, defaultParcelsDays: 6 })],
    });
    if (!price.ok) throw new Error("expected priced");
    expect(price.promise).toEqual({ days: 6, service: "parcels", source: "zone_default" });
  });

  it("returns the figure as a value, so a later zone edit cannot re-price an order", () => {
    // The order keeps what it was placed at because the number is copied onto it. This pins the
    // shape that makes that possible: what comes back is a plain value, not a live view of the row.
    const shop = [zone({ key: "cairo", governorateIds: [cairo.id], priceMinor: 4500 })];
    const price = shippingPriceFor({ address: { city: "Cairo" }, zones: shop });
    if (!price.ok) throw new Error("expected priced");
    shop[0].priceMinor = 9999;
    expect(price.feeMinor).toBe(4500);
  });
});
