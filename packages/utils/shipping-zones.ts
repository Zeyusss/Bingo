// The zones a shipping price hangs off, and the rates inside them.
//
// A zone is a name, the governorates it covers, and one or more ways of pricing delivery. Five zones
// cover the 27 governorates the carrier serves and a sixth is the fallback that prices an address no
// zone covers. The split is geographic rather than by the carrier's day figures: the days are the
// pair table's (see shipping-promise.ts) and the price is a business figure an admin edits, so the
// zones exist to be a small, editable set, not to model time.
//
// This module is the SEED and the invariants, not the live table: the live zones are rows an admin
// edits, and a zone edited in the dashboard is what checkout reads. What lives here is the shape the
// seed writes and the rules a zone table has to keep - at most one fallback, and no governorate left
// with neither a zone nor a fallback to price it. Overlap is deliberately NOT a fault any more: zones
// are tried in order and the first one covering the address wins, which is how a narrow exception
// ("Cairo") sits above a wide rule ("Egypt").
import { SHIPPING_GOVERNORATES } from "./shipping-promise";

/** How a rate is read: a number of piastres, or a share of the order's goods. */
export type ShippingRateType = "flat" | "percent";

export const SHIPPING_RATE_TYPES: readonly ShippingRateType[] = ["flat", "percent"];

export const isShippingRateType = (value: unknown): value is ShippingRateType =>
  value === "flat" || value === "percent";

/**
 * The denominator a percentage rate is stored against.
 *
 * Basis points, so 500 is 5% and 1250 is 12.5%. Whole percents would be a rate that cannot say 2.5%,
 * and a float would be a rate that is not exactly the figure an admin typed.
 */
export const PERCENT_BASIS_POINTS = 10_000;

export type ShippingMethodSeed = {
  name: string;
  /** Which method checkout charges: the lowest position in the zone. */
  position: number;
  rateType: ShippingRateType;
  /** Piastres when flat, basis points when percent. Null = nobody has set this rate yet. */
  rateValue: number | null;
  perItemMinor: number | null;
  freeAboveMinor: number | null;
};

export type ShippingZoneSeed = {
  /** Stable key, so a reseed updates the same row rather than creating a second one. */
  key: string;
  name: string;
  /** The carrier's own ids, from the table's governorate list. */
  governorateIds: number[];
  /** The order zones are tried in, low first. */
  position: number;
  /** The zone that prices what no other zone covers. One at most. */
  isFallback: boolean;
  /** A default the promise falls back to where the carrier's table has no pair. Null = the seed. */
  defaultParcelsDays: number | null;
  methods: ShippingMethodSeed[];
};

const id = (en: string): number => {
  const found = SHIPPING_GOVERNORATES.find((g) => g.en === en);
  if (!found) throw new Error(`no governorate named ${en} in the carrier's table`);
  return found.id;
};

/**
 * The rate every seeded zone starts with: a standard delivery nobody has priced.
 *
 * `rateValue: null` on purpose. A figure invented in a fixture would be charged to buyers as though
 * an administrator had chosen it, and the audit's unpriced count exists to say which zones are still
 * waiting for a person.
 */
const unpricedStandard = (): ShippingMethodSeed => ({
  name: "Standard delivery",
  position: 0,
  rateType: "flat",
  rateValue: null,
  perItemMinor: null,
  freeAboveMinor: null,
});

export const SHIPPING_ZONE_SEED: ShippingZoneSeed[] = [
  {
    key: "greater-cairo",
    name: "Greater Cairo",
    governorateIds: [id("Cairo"), id("Giza"), id("Qalyubia")],
    position: 0,
    isFallback: false,
    defaultParcelsDays: null,
    methods: [unpricedStandard()],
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
    position: 1,
    isFallback: false,
    defaultParcelsDays: null,
    methods: [unpricedStandard()],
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
    position: 2,
    isFallback: false,
    defaultParcelsDays: null,
    methods: [unpricedStandard()],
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
    position: 3,
    isFallback: false,
    defaultParcelsDays: null,
    methods: [unpricedStandard()],
  },
  {
    key: "frontier-and-coast",
    name: "Frontier and coast",
    governorateIds: [id("Matrouh"), id("Red Sea"), id("New Valley")],
    position: 4,
    isFallback: false,
    defaultParcelsDays: null,
    methods: [unpricedStandard()],
  },
  {
    // The last resort, and the reason an address nobody can place is a price rather than a refusal
    // once somebody has set it. It covers no governorate: it is reached by not matching anything.
    key: "rest-of-egypt",
    name: "Rest of Egypt",
    governorateIds: [],
    position: 5,
    isFallback: true,
    defaultParcelsDays: null,
    methods: [unpricedStandard()],
  },
];

/** The zones in the order they are tried: lowest position first, key breaking a tie. */
export const orderedZones = <T extends { position?: number | null; key: string }>(zones: T[]): T[] =>
  [...zones].sort((a, b) => {
    const byPosition = Number(a.position ?? 0) - Number(b.position ?? 0);
    if (byPosition !== 0) return byPosition;
    return String(a.key).localeCompare(String(b.key));
  });

/** The first zone covering a governorate, or null when no zone does. */
export const zoneOfGovernorate = <T extends { governorateIds: number[]; position?: number | null; key: string }>(
  zones: T[],
  governorateId: number,
): T | null => orderedZones(zones).find((zone) => (zone.governorateIds ?? []).includes(governorateId)) ?? null;

/** The zone that prices what no other zone covers, or null when the table has none. */
export const fallbackZoneOf = <T extends { isFallback?: boolean | null; position?: number | null; key: string }>(
  zones: T[],
): T | null => orderedZones(zones).find((zone) => zone.isFallback === true) ?? null;

/**
 * Why a zone table cannot be used, as a list of the problems - empty when it can.
 *
 * Called on the seed by a case and on the live rows by the audit: more than one fallback is a table
 * with two answers for the same address, and a governorate in no zone is a checkout with nothing to
 * charge it unless a fallback exists. Overlap is not listed - the order resolves it, and reporting it
 * would tell an admin their narrow-zone-above-wide-zone table is broken when it is the point.
 */
export const shippingZoneProblems = (
  zones: Array<{ name: string; governorateIds: number[]; isFallback?: boolean | null }>,
): string[] => {
  const problems: string[] = [];
  const fallbacks = zones.filter((zone) => zone.isFallback === true);
  if (fallbacks.length > 1) {
    problems.push(
      `${fallbacks.length} zones are each marked as the fallback (${fallbacks
        .map((zone) => zone.name)
        .join(", ")}), so an address no zone covers has no single answer`,
    );
  }
  if (fallbacks.length === 0) {
    const covered = new Set(zones.flatMap((zone) => zone.governorateIds ?? []));
    for (const governorate of SHIPPING_GOVERNORATES) {
      if (!covered.has(governorate.id)) {
        problems.push(
          `governorate ${governorate.id} (${governorate.en}) is in no zone, so a checkout cannot price an order to it`,
        );
      }
    }
  }
  return problems;
};
