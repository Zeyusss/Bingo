// The tables delivery is priced from, read once per checkout.
//
// No cache, deliberately. These are three small collections read once per checkout, and a cache would
// mean an admin who sets a zone's rate watches orders keep refusing for a minute afterwards - the one
// moment the number has to be the number they just typed.
import prisma from "@packages/libs/prisma";
import type { ShippingMethodRow, ShippingZoneRow } from "@packages/utils/shipping-price";

export type ShippingTables = {
  zones: ShippingZoneRow[];
  /** Admin figures per directed pair, keyed `${from}->${to}`. */
  overrides: Record<string, number>;
};

export const loadShippingTables = async (): Promise<ShippingTables> => {
  const [zones, methods, overrides] = await Promise.all([
    prisma.shipping_zones.findMany({
      // The platform's own table only. A shop's zones carry its id and price that shop's orders, so a
      // read that left them in would let one shop's rate price another shop's buyer.
      where: { ownerShopId: null },
      select: {
        key: true,
        name: true,
        governorateIds: true,
        // Read beside the ids, not instead of them: a row migrated to places prices from them and a row
        // not yet migrated prices from the ids, and which one a row is has to be visible here rather
        // than assumed from the seed.
        locations: true,
        position: true,
        isFallback: true,
        defaultParcelsDays: true,
      },
    }),
    prisma.shipping_zone_methods.findMany({
      select: {
        zoneKey: true,
        name: true,
        position: true,
        rateType: true,
        rateValue: true,
        perItemMinor: true,
        freeAboveMinor: true,
      },
    }),
    prisma.shipping_pair_overrides.findMany({
      select: { fromGovernorateId: true, toGovernorateId: true, days: true },
    }),
  ]);
  // The methods are read beside the zones rather than through a relation, because MongoDB cannot
  // enforce one: a relation onto a unique non-_id column is a constraint the database never checks,
  // and a required one would make a method row that outlived its zone unreadable instead of orphaned.
  const byZone = new Map<string, ShippingMethodRow[]>();
  for (const method of methods) {
    const bucket = byZone.get(method.zoneKey);
    if (bucket) bucket.push(method as ShippingMethodRow);
    else byZone.set(method.zoneKey, [method as ShippingMethodRow]);
  }
  return {
    zones: zones.map((zone) => ({
      // The cast is the column's type rather than a claim about it: `locations` arrives as JSON, and the
      // matcher reads it defensively (`zoneLocations`) because nothing on this side can promise what a
      // hand edit or an older writer left in it.
      ...(zone as unknown as Omit<ShippingZoneRow, "methods">),
      methods: byZone.get(zone.key) ?? [],
    })),
    overrides: Object.fromEntries(
      overrides.map((row) => [`${row.fromGovernorateId}->${row.toGovernorateId}`, row.days]),
    ),
  };
};
