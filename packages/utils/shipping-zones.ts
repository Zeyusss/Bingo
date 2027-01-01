// The zones a shipping price hangs off.
//
// A zone is a name, the governorates in it, and a price. Five of them cover the 27 governorates the
// carrier serves, and the split is geographic rather than by the carrier's day figures: the days are
// the pair table's (see shipping-promise.ts) and the price is a business figure an admin edits, so
// the zones exist to be a small, editable set, not to model time.
//
// This module is the SEED and the invariants, not the live table: the live zones are rows an admin
// edits, and a zone edited in the dashboard is what checkout reads. What lives here is the shape the
// seed writes and the two rules a zone table has to keep - every governorate in exactly one zone,
// and every governorate the carrier serves in some zone - because a governorate in two zones is an
// ambiguous price and a governorate in none is a checkout with nothing to charge.
import { SHIPPING_GOVERNORATES } from "./shipping-promise";

export type ShippingZoneSeed = {
  /** Stable key, so a reseed updates the same row rather than creating a second one. */
  key: string;
  name: string;
  /** The carrier's own ids, from the table's governorate list. */
  governorateIds: number[];
  /**
   * The price in minor units, or null for "nobody has set this zone's price yet".
   *
   * Null is not zero: zero is a decision to ship free, and null is the absence of a decision. The
   * seed sets null on purpose - a price invented in a fixture would be charged to buyers as if an
   * admin had chosen it.
   */
  priceMinor: number | null;
  /** A default the promise falls back to where the carrier's table has no pair. Null = the seed. */
  defaultParcelsDays: number | null;
};

const id = (en: string): number => {
  const found = SHIPPING_GOVERNORATES.find((g) => g.en === en);
  if (!found) throw new Error(`no governorate named ${en} in the carrier's table`);
  return found.id;
};

export const SHIPPING_ZONE_SEED: ShippingZoneSeed[] = [
  {
    key: "greater-cairo",
    name: "Greater Cairo",
    governorateIds: [id("Cairo"), id("Giza"), id("Qalyubia")],
    priceMinor: null,
    defaultParcelsDays: null,
  },
  {
    key: "delta",
    name: "Delta",
    governorateIds: [
      id("Alexandria"),
      id("Beheira"),
      id("Kafr El-Sheikh"),
      id("Gharbia"),
      id("Menoufia"),
      id("Damietta"),
      id("Dakahlia"),
      id("Sharqia"),
    ],
    priceMinor: null,
    defaultParcelsDays: null,
  },
  {
    key: "canal-and-sinai",
    name: "Canal and Sinai",
    governorateIds: [
      id("Ismailia"),
      id("Suez"),
      id("Port Said"),
      id("North Sinai"),
      id("South Sinai"),
    ],
    priceMinor: null,
    defaultParcelsDays: null,
  },
  {
    key: "upper-egypt",
    name: "Upper Egypt",
    governorateIds: [
      id("Fayoum"),
      id("Beni Suef"),
      id("Minya"),
      id("Asyut"),
      id("Sohag"),
      id("Qena"),
      id("Luxor"),
      id("Aswan"),
    ],
    priceMinor: null,
    defaultParcelsDays: null,
  },
  {
    key: "frontier-and-coast",
    name: "Frontier and coast",
    governorateIds: [id("Matrouh"), id("Red Sea"), id("New Valley")],
    priceMinor: null,
    defaultParcelsDays: null,
  },
];

/**
 * Why a zone table cannot be used, as a list of the problems - empty when it can.
 *
 * Called on the seed by a case and on the live rows by whatever writes them: a governorate in two
 * zones is an ambiguous price, and a governorate in none is a checkout that cannot price the order.
 */
export const shippingZoneProblems = (
  zones: Array<{ name: string; governorateIds: number[] }>,
): string[] => {
  const problems: string[] = [];
  const seen = new Map<number, string>();
  for (const zone of zones) {
    for (const governorateId of zone.governorateIds) {
      const first = seen.get(governorateId);
      if (first !== undefined) {
        problems.push(
          `governorate ${governorateId} is in two zones (${first} and ${zone.name}), so its price is ambiguous`,
        );
        continue;
      }
      seen.set(governorateId, zone.name);
    }
  }
  for (const governorate of SHIPPING_GOVERNORATES) {
    if (!seen.has(governorate.id)) {
      problems.push(
        `governorate ${governorate.id} (${governorate.en}) is in no zone, so a checkout cannot price an order to it`,
      );
    }
  }
  return problems;
};

/** The zone a governorate's orders are priced by, or null when the table has no answer. */
export const zoneOfGovernorate = <T extends { governorateIds: number[] }>(
  zones: T[],
  governorateId: number,
): T | null => zones.find((zone) => zone.governorateIds.includes(governorateId)) ?? null;
