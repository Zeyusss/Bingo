// What an order costs to ship, or why it cannot be priced at all.
//
// One function, because the answer is needed twice: once by the step that decides whether an order
// can be placed at all (before anything touches a card) and once by the write that copies the fee and
// the promise onto the order. Two computations of the same figure is how a screen and a charge come
// to disagree.
//
// The two refusals are deliberately different, because their fixes are different people's work:
//
//  - `zone_unpriced` - the destination is in a zone and nobody has set that zone's price. That is an
//    admin's two-minute fix, and it is what the dashboard counts.
//  - `destination_unknown` - the address does not name a governorate this platform serves. That is
//    the buyer's field to fix, and it is NOT counted as an unpriced zone: a count fed by addresses
//    nobody can read never reaches zero, which is how a real wall becomes invisible.
//
// The refusal exists rather than a default because the alternatives both promise money nobody chose:
// a platform default takes it from the buyer, free shipping takes it from the shop. A refusal takes
// nothing from anyone and says why.
import { governorateFromAddress } from "./governorate-from-address";
import { deliveryPromiseFor, type DeliveryPromise } from "./shipping-promise";
import { zoneOfGovernorate } from "./shipping-zones";

export type ShippingZoneRow = {
  key: string;
  name: string;
  governorateIds: number[];
  priceMinor: number | null;
  defaultParcelsDays?: number | null;
};

export type ShippingRefusal = "zone_unpriced" | "destination_unknown";

export type ShippingPrice =
  | {
      ok: true;
      /** The zone the fee came from. */
      zoneKey: string;
      zoneName: string;
      /** What the buyer pays for delivery, in minor units. */
      feeMinor: number;
      /** The carrier's governorate id the address resolved to. */
      governorateId: number;
      governorateEn: string;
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

/**
 * Price a destination.
 *
 * `overrides` is the admin's own figure per directed pair, keyed `${from}->${to}` - passed in rather
 * than read here so this stays a pure function of the tables it is given, and so a caller that has
 * already read them does not read them twice inside one checkout.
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
   * table) rather than a guess at the pair. A coarser promise a reader can see the source of beats a
   * precise one nobody can explain.
   */
  fromGovernorateId?: number | null;
}): ShippingPrice => {
  const governorate = governorateFromAddress(input.address ?? {});
  if (!governorate) return { ok: false, reason: "destination_unknown" };
  const zone = zoneOfGovernorate(input.zones, governorate.id);
  if (!zone) {
    // A governorate the platform serves but no zone prices is a table that is wrong, not a buyer's
    // mistake - so it is reported as unpriced rather than as an unknown destination, and the admin
    // surface sees it.
    return {
      ok: false,
      reason: "zone_unpriced",
      governorateId: governorate.id,
      governorateEn: governorate.en,
    };
  }
  const priceMinor = zone.priceMinor;
  if (typeof priceMinor !== "number" || !Number.isFinite(priceMinor) || priceMinor < 0) {
    return {
      ok: false,
      reason: "zone_unpriced",
      governorateId: governorate.id,
      governorateEn: governorate.en,
      zoneKey: zone.key,
      zoneName: zone.name,
    };
  }
  const from = input.fromGovernorateId ?? null;
  const promise = deliveryPromiseFor({
    from: from ?? governorate.id,
    to: governorate.id,
    // An override is a decision about a pair, so it only applies when the pair is known.
    overrideDays: from === null ? null : (input.overrides?.[`${from}->${governorate.id}`] ?? null),
    zoneDefaultDays: zone.defaultParcelsDays ?? null,
    // With no origin the pair is unknown, so the table is not consulted at all: asking it for a pair
    // we cannot name is how the wrong row gets read.
    pairKnown: from !== null,
  });
  return {
    ok: true,
    zoneKey: zone.key,
    zoneName: zone.name,
    feeMinor: Math.round(priceMinor),
    governorateId: governorate.id,
    governorateEn: governorate.en,
    promise,
    zoneDefaultDays: zone.defaultParcelsDays ?? null,
  };
};
