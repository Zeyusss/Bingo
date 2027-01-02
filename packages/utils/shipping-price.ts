// What an order costs to ship, or why it cannot be priced at all.
//
// One function, because the answer is needed twice: once by the step that decides whether an order
// can be placed at all (before anything touches a card) and once by the write that copies the fee and
// the promise onto each order. Two computations of the same figure is how a screen and a charge come
// to disagree.
//
// The price is a ZONE's, read from the first zone covering the address, and inside it the first
// method - so the table answers "which zone" by order and "which rate" by order too, and a narrow
// zone above a wide one is how an exception is expressed. A zone flagged as the fallback answers an
// address no zone covers, including one naming no governorate we serve.
//
// "Covering the address" is a comparison of PLACES (shipping-places.ts): the address names the country,
// the continent, the governorate and the postcode it can be read as, and a zone matches when a place it
// covers answers one of them. A row that carries only the carrier's governorate ids still answers
// exactly as it did before - `zoneLocations` reads those ids as places when the row holds no list of its
// own - so moving coverage onto places changes no price, which is the whole reason the two columns
// coexist for a release.
//
// A rate is one of two shapes and the difference is the whole reason this file changed:
//
//  - `flat` - a number of piastres, the figure an admin typed.
//  - `percent` - a share of the order's goods AFTER the coupon, in basis points. The goods figure and
//    not the total, because the total carries delivery: a percentage of a figure that contains the
//    percentage is a rate that never converges. After the coupon because a discount is money the
//    buyer did not pay, and a share of money they did not pay is a charge nobody agreed to.
//
// A per-item figure is added on top of either shape, and a free-above threshold zeroes the whole fee
// once the order's goods reach it. Both are optional and absent means nothing.
//
// The two refusals are deliberately different, because their fixes are different people's work:
//
//  - `zone_unpriced` - the destination is in a zone (or in the fallback) and nobody has set that
//    zone's rate. That is an admin's two-minute fix, and it is what the dashboard counts.
//  - `destination_unknown` - the address does not name a governorate this platform serves AND the
//    table has no fallback zone. That is the buyer's field to fix, and it is NOT counted as an
//    unpriced zone: a count fed by addresses nobody can read never reaches zero.
//
// The refusal exists rather than a default because the alternatives both promise money nobody chose:
// a platform default takes it from the buyer, free shipping takes it from the shop. A refusal takes
// nothing from anyone and says why.
import { placesFromAddress, type ShippingPlace } from "./shipping-places";
import { deliveryPromiseFor, type DeliveryPromise } from "./shipping-promise";
import {
  PERCENT_BASIS_POINTS,
  fallbackZoneOf,
  zoneOfPlaces,
  type ShippingRateType,
} from "./shipping-zones";

/** The rate a method charges, in the shape the pricing reads it. */
export type ShippingRate = {
  rateType: ShippingRateType;
  /** Piastres when flat, basis points when percent. Null = nobody has set this rate yet. */
  rateValue: number | null;
  perItemMinor?: number | null;
  freeAboveMinor?: number | null;
};

export type ShippingMethodRow = ShippingRate & {
  name?: string;
  position?: number | null;
};

export type ShippingZoneRow = {
  key: string;
  name: string;
  governorateIds: number[];
  /**
   * The places the zone covers. Absent on a row written before zones carried places, and read as the
   * governorate ids above when it is; present and empty means the zone covers nothing (the fallback).
   */
  locations?: ShippingPlace[] | null;
  /** The order zones are tried in, low first. Absent on a row written before zones were ordered. */
  position?: number | null;
  /** The zone that prices what no other zone covers. One at most. */
  isFallback?: boolean | null;
  defaultParcelsDays?: number | null;
  /** The rates in the zone. Absent or empty is a zone nobody has priced. */
  methods?: ShippingMethodRow[];
};

export type ShippingRefusal = "zone_unpriced" | "destination_unknown";

export type ShippingPrice =
  | {
      ok: true;
      /** The zone the fee came from. */
      zoneKey: string;
      zoneName: string;
      /** The method inside it that was charged. */
      methodName: string;
      rateType: ShippingRateType;
      rateValue: number;
      /** Per unit ordered, in piastres, as the charged method carries it. */
      perItemMinor: number | null;
      /** Free delivery once the order's goods reach this figure, in piastres. */
      freeAboveMinor: number | null;
      /** What the buyer pays for delivery, in minor units. */
      feeMinor: number;
      /** True when the free-above threshold zeroed the fee rather than the rate being zero. */
      freeShipping: boolean;
      /** The carrier's governorate id the address resolved to. Absent when the fallback priced it. */
      governorateId?: number;
      governorateEn?: string;
      /**
       * The destination-level promise: the pair's days when `fromGovernorateId` was given, the zone's
       * default otherwise. A checkout with several shops cannot use this one - the pair is per shop -
       * and computes its own per order; it is here so a caller that has a single origin gets the
       * answer with the fee rather than computing the two apart.
       */
      promise: DeliveryPromise;
      /** The zone's own fallback days, so a caller pricing a second parcel can answer the same way. */
      zoneDefaultDays: number | null;
    }
  | {
      ok: false;
      reason: ShippingRefusal;
      /** The governorate, when the address did resolve and only the price is missing. */
      governorateId?: number;
      governorateEn?: string;
      zoneKey?: string;
      zoneName?: string;
    };

const wholeMinor = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

/** The method a zone charges: the lowest position, key order never entering into it. */
export const firstMethodOf = (zone: { methods?: ShippingMethodRow[] }): ShippingMethodRow | null => {
  const methods = zone.methods ?? [];
  if (methods.length === 0) return null;
  return [...methods].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))[0] ?? null;
};

/**
 * What one order pays for delivery under this rate, or null when the rate is not a figure anybody set.
 *
 * Pure and separate because the checkout needs it per shop: a percentage of what that shop sells, and
 * a per-item figure on the units that shop ships. The destination-level answer below is the same
 * arithmetic on the whole cart, so the two cannot drift.
 */
export const shippingFeeMinorFor = (
  rate: ShippingRate,
  input: { goodsMinor: number; itemCount: number },
): number | null => {
  const rateValue = wholeMinor(rate.rateValue);
  if (rateValue === null || rateValue < 0) return null;
  const goods = Number.isFinite(input.goodsMinor) ? Math.max(0, Math.round(input.goodsMinor)) : 0;
  const freeAbove = wholeMinor(rate.freeAboveMinor);
  if (freeAbove !== null && goods >= freeAbove) return 0;
  const base =
    rate.rateType === "percent"
      ? Math.round((goods * rateValue) / PERCENT_BASIS_POINTS)
      : rateValue;
  const perItem = wholeMinor(rate.perItemMinor) ?? 0;
  const itemCount = Number.isFinite(input.itemCount) ? Math.max(0, Math.round(input.itemCount)) : 0;
  const fee = base + Math.max(0, perItem) * itemCount;
  return Number.isFinite(fee) && fee >= 0 ? fee : null;
};

/**
 * The fee one order is charged, from a destination that already priced.
 *
 * A priced destination's rate has answered `shippingFeeMinorFor` once already, so a null here is a
 * rate that passed that check and then failed the identical one - it cannot happen without editing
 * this file. Zero would be a free shipment nobody chose, so the safe reading is the one that refuses.
 */
export const pricedShippingFeeMinorFor = (
  price: Extract<ShippingPrice, { ok: true }>,
  goodsMinor: number,
  itemCount: number,
): number => {
  const fee = shippingFeeMinorFor(price, { goodsMinor, itemCount });
  if (fee === null) throw new Error("a priced zone's rate answered no fee for an order");
  return fee;
};

/**
 * Price a destination.
 *
 * `overrides` is the admin's own figure per directed pair, keyed `${from}->${to}` - passed in rather
 * than read here so this stays a pure function of the tables it is given, and so a caller that has
 * already read them does not read them twice inside one checkout.
 *
 * `goodsMinor` is the order's goods after coupon, which a percentage rate is a share of, and
 * `itemCount` the units a per-item rate is charged on. A caller with neither - a screen showing a
 * zone's rate - passes nothing and gets the flat answer, which is what a zone's rate is worth before
 * an order exists.
 */
export const shippingPriceFor = (input: {
  address: { city?: unknown; street?: unknown; country?: unknown };
  zones: ShippingZoneRow[];
  overrides?: Record<string, number>;
  /**
   * Where the parcel ships FROM - the shop's governorate, when it has one. The carrier's table is
   * directed, so the days are a property of the pair. Where a shop has no governorate recorded, the
   * promise is answered by the destination zone's default with its source recorded as
   * `zone_default`, which is the conservative figure (the seeded default is the worst case in the
   * table) rather than a guess at the pair.
   */
  fromGovernorateId?: number | null;
  /** The order's goods after coupon, in piastres, when the caller has an order to price. */
  goodsMinor?: number;
  /** The units in the order, when the caller has one. */
  itemCount?: number;
}): ShippingPrice => {
  // What the address names, and the governorate it resolved to. Read once: the governorate is one of
  // the places, so asking the resolver again for the answer would be a second read that could disagree.
  const named = placesFromAddress(input.address ?? {});
  const governorate = named.governorate;
  // The zone is the first one covering a place the address names, and the fallback when none does -
  // which is also the answer for an address naming nothing this table can read. Order matters: a narrow
  // zone above a wide one is how an exception is expressed, so this is the one place the order is read.
  const zone = zoneOfPlaces(input.zones, named.places) ?? fallbackZoneOf(input.zones);
  if (!zone) {
    // No zone covers it and there is no fallback: the table has no answer for this address at all.
    // A governorate the platform serves but no zone prices is a table that is wrong, not a buyer's
    // mistake - so it is reported as unpriced rather than as an unknown destination.
    if (!governorate) return { ok: false, reason: "destination_unknown" };
    return {
      ok: false,
      reason: "zone_unpriced",
      governorateId: governorate.id,
      governorateEn: governorate.en,
    };
  }

  const method = firstMethodOf(zone);
  const feeMinor = method
    ? shippingFeeMinorFor(method, {
        goodsMinor: input.goodsMinor ?? 0,
        itemCount: input.itemCount ?? 0,
      })
    : null;
  if (feeMinor === null) {
    return {
      ok: false,
      reason: "zone_unpriced",
      governorateId: governorate?.id,
      governorateEn: governorate?.en,
      zoneKey: zone.key,
      zoneName: zone.name,
    };
  }

  const from = input.fromGovernorateId ?? null;
  const promise = deliveryPromiseFor({
    // The origin is the shop's, when it has one. Substituting the destination for it would name a pair
    // nobody chose - a shop with no address is not a shop that ships from the buyer's own governorate -
    // and the table would answer with a figure that looks measured and is invented.
    from,
    to: governorate?.id ?? null,
    // An override is a decision about a pair, so it only applies when the pair is known.
    overrideDays:
      from === null || !governorate
        ? null
        : (input.overrides?.[`${from}->${governorate.id}`] ?? null),
    zoneDefaultDays: zone.defaultParcelsDays ?? null,
  });
  const freeAbove = wholeMinor(method?.freeAboveMinor);
  return {
    ok: true,
    zoneKey: zone.key,
    zoneName: zone.name,
    methodName: method?.name ?? "Delivery",
    rateType: method?.rateType ?? "flat",
    rateValue: wholeMinor(method?.rateValue) ?? 0,
    perItemMinor: wholeMinor(method?.perItemMinor),
    freeAboveMinor: wholeMinor(method?.freeAboveMinor),
    feeMinor,
    freeShipping:
      freeAbove !== null &&
      Math.max(0, Math.round(input.goodsMinor ?? 0)) >= freeAbove,
    governorateId: governorate?.id,
    governorateEn: governorate?.en,
    promise,
    zoneDefaultDays: zone.defaultParcelsDays ?? null,
  };
};
