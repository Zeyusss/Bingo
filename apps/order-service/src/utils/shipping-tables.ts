// The two tables delivery is priced from, read once per checkout.
//
// No cache, deliberately. These are two small collections read once per checkout, and a cache would
// mean an admin who sets a zone's price watches orders keep refusing for a minute afterwards - the
// one moment the number has to be the number they just typed.
import prisma from "@packages/libs/prisma";
import type { ShippingZoneRow } from "@packages/utils/shipping-price";

export type ShippingTables = {
  zones: ShippingZoneRow[];
  /** Admin figures per directed pair, keyed `${from}->${to}`. */
  overrides: Record<string, number>;
};

export const loadShippingTables = async (): Promise<ShippingTables> => {
  const [zones, overrides] = await Promise.all([
    prisma.shipping_zones.findMany({
      select: {
        key: true,
        name: true,
        governorateIds: true,
        priceMinor: true,
        defaultParcelsDays: true,
      },
    }),
    prisma.shipping_pair_overrides.findMany({
      select: { fromGovernorateId: true, toGovernorateId: true, days: true },
    }),
  ]);
  return {
    zones: zones as ShippingZoneRow[],
    overrides: Object.fromEntries(
      overrides.map((row) => [`${row.fromGovernorateId}->${row.toGovernorateId}`, row.days]),
    ),
  };
};
