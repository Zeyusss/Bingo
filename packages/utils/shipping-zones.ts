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
//
// What a zone covers is a list of PLACES - a governorate, a country, a continent, a postcode - mixed in
// one list, because a rule is one fact and the kinds relate to each other in one function
// (shipping-places.ts). `governorateIds` is still written beside them for one release: it is the
// column the migration reads and the count that ends it, and a read prefers `locations` whenever that
// field is present, an empty list included.
import { SHIPPING_GOVERNORATES, type ShippingGovernorate } from "./shipping-promise";
import {
  locationsFromGovernorateIds,
  placeCovers,
  zoneLocations,
  type ShippingPlace,
} from "./shipping-places";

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
  /** The carrier's own ids, from the table's governorate list. The migration source, for one release. */
  governorateIds: number[];
  /** What the zone covers, as places. Written from `governorateIds` so the two cannot say different things. */
  locations: ShippingPlace[];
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

const SEED_ROWS: Array<Omit<ShippingZoneSeed, "locations">> = [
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

/**
 * The seed, with each zone's coverage written twice on purpose: the ids it always carried and the
 * places that replace them.
 *
 * Computed from the ids rather than typed beside them, because two lists of the same fact drift - and
 * a seed that said one thing in `governorateIds` and another in `locations` would be a zone whose
 * coverage depends on which column a reader happens to prefer.
 */
export const SHIPPING_ZONE_SEED: ShippingZoneSeed[] = SEED_ROWS.map((zone) => ({
  ...zone,
  locations: locationsFromGovernorateIds(zone.governorateIds),
}));

/**
 * What a fresh environment's platform table charges, by zone key.
 *
 * The seed above creates the rows with every rate null on purpose - "a figure invented in a fixture
 * would be charged to buyers as though an administrator had chosen it" - and that is right for a test
 * fixture. It is wrong for a deploy: an environment with six unpriced rows refuses every checkout with
 * "not priced yet", which a buyer reads as broken rather than as unconfigured. So the figures live
 * here, once, typed as the same `ShippingMethodSeed` the seed writes, and the deploy script prices the
 * table from them.
 *
 * These are a starting set at Bingo's own platform rates - what a buyer pays a shop that has no table
 * of its own - and they are provisional: the delivery screen is where they change, and the card there
 * marks every zone still charging the seeded figure. A figure here is a price a buyer can be charged
 * on day one, so a wrong one is a wrong charge rather than a cosmetic default.
 *
 * One figure per zone, on purpose. No zone carries a per-item charge or a free-above waiver, because
 * either is a second decision - how much a unit adds, and where delivery stops costing anything - and
 * the seed is not the place to make it. A uniform shape also means the whole set can be replaced a
 * zone at a time without any zone quietly charging two things at once.
 *
 * `frontier-and-coast` is a share of the order's goods rather than a figure, which is why this is the
 * method type and not a number: a constant that could only hold piastres would silently price that
 * zone as 2.50 EGP instead of 2.50%.
 */
export const SHIPPING_ZONE_DEFAULT_RATES: Record<string, ShippingMethodSeed> = {
  "greater-cairo": {
    name: "Standard delivery",
    position: 0,
    rateType: "flat",
    rateValue: 3500,
    perItemMinor: null,
    freeAboveMinor: null,
  },
  delta: {
    name: "Standard delivery",
    position: 0,
    rateType: "flat",
    rateValue: 4500,
    perItemMinor: null,
    freeAboveMinor: null,
  },
  "canal-and-sinai": {
    name: "Standard delivery",
    position: 0,
    rateType: "flat",
    rateValue: 5500,
    perItemMinor: null,
    freeAboveMinor: null,
  },
  "upper-egypt": {
    name: "Standard delivery",
    position: 0,
    rateType: "flat",
    rateValue: 6000,
    perItemMinor: null,
    freeAboveMinor: null,
  },
  "frontier-and-coast": {
    name: "Standard delivery",
    position: 0,
    rateType: "percent",
    // Basis points: 250 is 2.50% of the order's goods.
    rateValue: 250,
    perItemMinor: null,
    freeAboveMinor: null,
  },
  "rest-of-egypt": {
    name: "Standard delivery",
    position: 0,
    rateType: "flat",
    rateValue: 7500,
    perItemMinor: null,
    freeAboveMinor: null,
  },
};

/** The zones in the order they are tried: lowest position first, key breaking a tie. */
export const orderedZones = <T extends { position?: number | null; key: string }>(zones: T[]): T[] =>
  [...zones].sort((a, b) => {
    const byPosition = Number(a.position ?? 0) - Number(b.position ?? 0);
    if (byPosition !== 0) return byPosition;
    return String(a.key).localeCompare(String(b.key));
  });

/**
 * The first zone covering any place the address names, or null when none does.
 *
 * The order is the rule and the only rule. A zone whose places are all covered by an earlier zone's is
 * a zone that never prices anything - which the shadow warning names, rather than a fault this refuses:
 * a table is edited into that state one move at a time, and a save that refused the move would leave
 * the admin with a list they cannot rearrange.
 *
 * The fallback is reached by matching nothing, which is why its own list is empty on purpose: it is a
 * row in the same order like any other, and a fallback that covered a place would take that place from
 * every zone below it.
 */
export const zoneOfPlaces = <
  T extends { locations?: unknown; governorateIds?: number[] | null; position?: number | null; key: string },
>(
  zones: T[],
  places: ShippingPlace[],
): T | null =>
  orderedZones(zones).find((zone) => {
    const covered = zoneLocations(zone);
    return covered.some((place) => places.some((named) => placeCovers(place, named)));
  }) ?? null;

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
export type ShippingZoneFaults = {
  /**
   * Faults that are not about coverage: two zones both marked as the fallback, so one address has two
   * answers. These are sentences because they are one fact each.
   */
  structural: string[];
  /** Every governorate no zone covers, in the carrier's own order, as rows rather than prose. */
  uncovered: ShippingGovernorate[];
};

/**
 * What is wrong with a zone table, split into the faults that are sentences and the coverage gap that
 * is a list.
 *
 * The split exists because the two read differently. A structural fault is one thing a person fixes
 * and reads as a sentence; a governorate no zone covers is a count and a list, and printing one
 * sentence per governorate turns a table nobody has touched yet into twenty-seven lines of amber that
 * say the same thing. The screen prints the count, names a couple, and puts the rest behind a
 * disclosure - so it needs the rows, not the prose.
 */
export const shippingZoneFaults = (
  zones: Array<{ name: string; governorateIds: number[]; isFallback?: boolean | null }>,
): ShippingZoneFaults => {
  const structural: string[] = [];
  const fallbacks = zones.filter((zone) => zone.isFallback === true);
  if (fallbacks.length > 1) {
    structural.push(
      `${fallbacks.length} zones are each marked as the fallback (${fallbacks
        .map((zone) => zone.name)
        .join(", ")}), so an address no zone covers has no single answer`,
    );
  }
  const covered = new Set(zones.flatMap((zone) => zone.governorateIds ?? []));
  return {
    structural,
    uncovered: SHIPPING_GOVERNORATES.filter((governorate) => !covered.has(governorate.id)),
  };
};

/**
 * The faults as prose, for the places that print a list rather than render a screen - the seed's own
 * self-check, which reports what it found in the words a person can read in a response.
 *
 * Uncovered governorates are named here only when there is no fallback zone: with one, a governorate
 * no zone covers is still priced, so it is not a fault. The screen reads `shippingZoneFaults` instead
 * and says the count either way.
 */
export const shippingZoneProblems = (
  zones: Array<{ name: string; governorateIds: number[]; isFallback?: boolean | null }>,
): string[] => {
  const faults = shippingZoneFaults(zones);
  const uncovered = zones.some((zone) => zone.isFallback === true) ? [] : faults.uncovered;
  return [
    ...faults.structural,
    ...uncovered.map(
      (governorate) =>
        `governorate ${governorate.id} (${governorate.en}) is in no zone, so a checkout cannot price an order to it`,
    ),
  ];
};
