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

/**
 * The delivery tables of the shops in a cart that price their own, by shop id.
 *
 * A shop's rows live in the same collections as the platform's, marked with the shop's id in
 * `ownerShopId`. Only shops whose `shippingMode` is "own" are read: a shop that has rows but is back
 * on the platform's table must not have them priced from, or switching back would change nothing.
 *
 * A shop with no row of its own for the destination is NOT answered here - the caller keeps the
 * platform's price for it, which is what stops a seller leaving an address they do not cover
 * unpriced. What this answers is "what does this shop charge, when it charges at all".
 */
export const loadShopShippingTables = async (
  shopIds: string[],
): Promise<Map<string, ShippingZoneRow[]>> => {
  const tables = new Map<string, ShippingZoneRow[]>();
  if (shopIds.length === 0) return tables;
  const shops = await prisma.shops.findMany({
    where: { id: { in: shopIds }, shippingMode: "own" },
    select: { id: true },
  });
  if (shops.length === 0) return tables;
  const ownerIds = shops.map((shop) => shop.id);
  const zones = await prisma.shipping_zones.findMany({
    where: { ownerShopId: { in: ownerIds } },
    select: {
      key: true,
      name: true,
      governorateIds: true,
      locations: true,
      position: true,
      isFallback: true,
      defaultParcelsDays: true,
      ownerShopId: true,
    },
  });
  if (zones.length === 0) return tables;
  const methods = await prisma.shipping_zone_methods.findMany({
    where: { zoneKey: { in: zones.map((zone) => zone.key) } },
    select: {
      zoneKey: true,
      name: true,
      position: true,
      rateType: true,
      rateValue: true,
      perItemMinor: true,
      freeAboveMinor: true,
    },
  });
  const methodsByZone = new Map<string, ShippingMethodRow[]>();
  for (const method of methods) {
    const bucket = methodsByZone.get(method.zoneKey);
    if (bucket) bucket.push(method as ShippingMethodRow);
    else methodsByZone.set(method.zoneKey, [method as ShippingMethodRow]);
  }
  for (const zone of zones) {
    const { ownerShopId, ...row } = zone as typeof zone & { ownerShopId: string | null };
    if (!ownerShopId) continue;
    const bucket = tables.get(ownerShopId) ?? [];
    bucket.push({
      ...row,
      // A shop's rows are written with `locations` and never with the carrier's ids, so this is the
      // field that prices them; the cast is the column's JSON type, not a claim about its contents.
      locations: (row.locations as ShippingZoneRow["locations"]) ?? null,
      methods: methodsByZone.get(zone.key) ?? [],
    } as ShippingZoneRow);
    tables.set(ownerShopId, bucket);
  }
  return tables;
};
