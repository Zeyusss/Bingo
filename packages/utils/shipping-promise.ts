// What we promise a buyer about delivery time, and where the promise came from.
//
// Two layers, because the two facts have two sources. The PRICE is a zone's: a few rows an admin
// edits, governorates grouped under a name and a figure. The TIME is a pair's: Egypt Post publishes
// a delivery-days grid for every directed pair of governorates, and it is not collapsible into
// zones - Cairo to Aswan is 4 days where Red Sea to Aswan is 3 - so a band would be wrong in the
// permissive direction for some pairs. The grid is the truth; the zone carries a default only for
// the pairs the grid does not answer.
//
// It does not answer four of them: the published table is missing Matrouh -> South Sinai, South
// Sinai -> Matrouh, Aswan -> North Sinai and North Sinai -> Aswan. So the default is not decoration
// for a governorate added later - it is the live answer for those four pairs, and it is seeded to
// the longest figure the carrier publishes anywhere (5 parcels) rather than an average, because a
// fallback that guesses short is a promise we break.
//
// The service level is recorded with the promise and is always the one the price buys. Express is a
// different product; its days are in the table and are carried, and no parcels order is promised
// them.
//
// This file answers "what do we promise"; it does not decide what a buyer sees or what an order
// stores. Both read the answer and keep it, because a later edit to a zone or the table must not
// rewrite an order that was placed before it.
import pairs from "./fixtures/egypt-post-pairs";

/** The service a parcels order is promised on. The one the price buys. */
export const PROMISED_SERVICE = "parcels" as const;

/** The longest figure the carrier publishes for ordinary parcels anywhere in the table. */
export const ZONE_DEFAULT_PARCELS_DAYS = 5;

/** The same, for express - carried so a zone's default cannot be short if express is ever sold. */
export const ZONE_DEFAULT_EXPRESS_DAYS = 4;

export type ShippingGovernorate = { id: number; en: string; ar: string };

export type DeliverySource = "pair" | "zone_default" | "override";

export type DeliveryPromise = {
  /** Days from the order to the parcel arriving, as the carrier counts them. */
  days: number;
  /** Which service that figure belongs to. Always `parcels` for a promise. */
  service: typeof PROMISED_SERVICE;
  /** Which of the three answered: the pair, the zone's default, or an admin's override. */
  source: DeliverySource;
};

export const SHIPPING_GOVERNORATES: ShippingGovernorate[] = pairs.governorates;

export const SHIPPING_TABLE = {
  sourceUrl: pairs.sourceUrl,
  retrievedAt: pairs.retrievedAt,
};

const byPair = new Map<string, { parcels: number; express: number }>();
for (const [from, to, parcels, express] of pairs.pairs as number[][]) {
  byPair.set(`${from}->${to}`, { parcels, express });
}

const key = (from: number, to: number) => `${from}->${to}`;

/** The carrier's own figures for a directed pair, or null where the table has no row. */
export const pairDaysFor = (
  from: number,
  to: number,
): { parcels: number; express: number } | null => byPair.get(key(from, to)) ?? null;

/**
 * The pairs the carrier's table does not answer, as directed rows.
 *
 * Counted rather than assumed: a table with a hole in it is a fact an admin should be able to see,
 * and the four are listed so nobody discovers them from a late delivery.
 */
export const missingPairDays = (): Array<{ from: number; to: number }> => {
  const missing: Array<{ from: number; to: number }> = [];
  for (const from of SHIPPING_GOVERNORATES) {
    for (const to of SHIPPING_GOVERNORATES) {
      if (!byPair.has(key(from.id, to.id))) missing.push({ from: from.id, to: to.id });
    }
  }
  return missing;
};

/**
 * What we promise for a directed pair.
 *
 * An admin's override for the pair beats the table, because the table is a carrier's published
 * figure and our promise to a buyer may be stricter; the table beats the zone's default; the zone's
 * default beats nothing, and is what answers the four holes.
 */
export const deliveryPromiseFor = (input: {
  /**
   * The governorate the parcel ships from and the one it ships to. Null on either end means the pair
   * cannot be named - a shop with no address, or a destination the fallback zone priced because no
   * governorate matched - and a pair nobody can name is not looked up at all.
   */
  from: number | null;
  to: number | null;
  /** An admin's figure for this pair, if one was set. */
  overrideDays?: number | null;
  /** The zone's own default, if the zone carries one. */
  zoneDefaultDays?: number | null;
  /**
   * Whether both ends of the pair are known. Defaults to whether `from` and `to` are both numbers. A
   * caller that has no origin for the parcel passes false: the table cannot answer a pair nobody can
   * name, and looking one up anyway is how the wrong row gets read.
   */
  pairKnown?: boolean;
}): DeliveryPromise => {
  const override = input.overrideDays;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return { days: Math.round(override), service: PROMISED_SERVICE, source: "override" };
  }
  const named =
    typeof input.from === "number" &&
    Number.isFinite(input.from) &&
    typeof input.to === "number" &&
    Number.isFinite(input.to);
  const pairKnown = input.pairKnown === false ? false : named;
  const pair = pairKnown && named ? pairDaysFor(input.from as number, input.to as number) : null;
  if (pair) return { days: pair.parcels, service: PROMISED_SERVICE, source: "pair" };
  const zoneDefault = input.zoneDefaultDays;
  if (typeof zoneDefault === "number" && Number.isFinite(zoneDefault) && zoneDefault > 0) {
    return { days: Math.round(zoneDefault), service: PROMISED_SERVICE, source: "zone_default" };
  }
  return { days: ZONE_DEFAULT_PARCELS_DAYS, service: PROMISED_SERVICE, source: "zone_default" };
};
