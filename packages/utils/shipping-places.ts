// What an address names, and what a zone covers.
//
// A zone used to cover a list of the carrier's governorate ids, and the checkout matched by asking one
// question: which governorate does this address name? One question with one answer is a zone that
// cannot say "all of Egypt", "the postcodes that start 44" or "anywhere in Africa", and a second
// country would need a second list and a second matcher.
//
// A PLACE is one fact about where a parcel goes: a governorate, a country, a continent, a postcode. A
// zone holds a list of them, mixed, and an address names the places it can be read as. Matching is then
// one relation between two places - `placeCovers` - instead of a rule per kind, and that same relation
// is what makes a shadowed zone computable: a zone whose places are all covered by an earlier zone's
// never prices anything. One function, two readers, so the screen and the audit cannot disagree about
// which zone answered.
//
// The kinds are not equal, and saying how they relate here is the point:
//
//  - a continent covers every country on it, and every governorate in one of those countries;
//  - a country covers every governorate in it;
//  - a governorate covers itself;
//  - a postcode is covered by another postcode and by nothing else. A postcode does not say which
//    country it is in - "12345" exists on several continents - so a country covering it would be a
//    claim about data nothing here holds.
//
// This module is the vocabulary and the relation. The table-level readers - which zone wins, what is
// shadowed - live in shipping-zones.ts beside the ordering they need, and the pricing in
// shipping-price.ts beside the rate it reads.
import { normalizeCountryCode } from "@packages/libs/validation/country";
import { EGYPT_COUNTRY_NAMES, governorateFromAddress, normalisePlaceName } from "./governorate-from-address";
import { SHIPPING_GOVERNORATES } from "./shipping-promise";

/** The kinds of place a zone can cover. */
export type ShippingPlaceKind = "governorate" | "country" | "continent" | "postcode";

export const SHIPPING_PLACE_KINDS: readonly ShippingPlaceKind[] = [
  "governorate",
  "country",
  "continent",
  "postcode",
];

export const isShippingPlaceKind = (value: unknown): value is ShippingPlaceKind =>
  value === "governorate" || value === "country" || value === "continent" || value === "postcode";

/**
 * One fact about where a parcel goes.
 *
 * `code` is a string for every kind - the carrier's governorate id as text, an ISO 3166-1 alpha-2
 * country code, a continent code, or the postcode literal. One shape rather than four: a list that
 * mixes kinds is what a zone holds, and a union of four objects would make every read of it a switch.
 */
export type ShippingPlace = { kind: ShippingPlaceKind; code: string };

/** A place's identity, for comparing two lists without caring about their order. */
export const placeKeyOf = (place: ShippingPlace): string => `${place.kind}:${place.code}`;

/**
 * The country each continent code stands for, and the countries this platform can name.
 *
 * Deliberately one row. The carrier is Egypt Post and the platform serves Egypt, so Egypt is the only
 * country a continent zone can match today; every other kind is off until a carrier is signed for it
 * (see the design this came from). A country joins this table in the review that turns its kind on,
 * with the coverage that makes the answer real.
 *
 * A code absent from here yields NO continent place, which is the safe direction: a continent zone
 * then does not match that country at all, and the address falls to the fallback or the refusal. The
 * alternative - guessing which continent a country is on from its name - would price a parcel by a
 * rule nobody chose, and this file is the one place that would be invisible from the outside.
 */
const CONTINENT_BY_COUNTRY: Record<string, string> = {
  EG: "AF",
};

/** The continent a country is on, or null when this table does not name that country yet. */
export const continentOfCountry = (code: string): string | null =>
  CONTINENT_BY_COUNTRY[String(code ?? "").toUpperCase()] ?? null;

/**
 * The country a governorate is in, from the carrier's own table.
 *
 * Every governorate the carrier serves is Egyptian, because the table is Egypt Post's. A code the
 * table does not carry is in no country this platform knows, and null says so rather than assuming
 * Egypt - a country zone must not match a governorate nobody can place.
 */
export const countryOfGovernorate = (code: string): string | null => {
  const id = Number(code);
  if (!Number.isInteger(id)) return null;
  return SHIPPING_GOVERNORATES.some((governorate) => governorate.id === id) ? "EG" : null;
};

/**
 * A postcode reduced to what two spellings of it agree on: whitespace removed, uppercased.
 *
 * Only that. A postcode typed "123 45" and the same one typed "12345" are the same postcode, so the
 * space goes; nothing else does, because every other transformation is a guess about a country's
 * format that this file would be making for all of them.
 */
export const normalisePostcode = (value: unknown): string =>
  String(value ?? "").trim().replace(/\s+/g, "").toUpperCase();

/**
 * Whether one postcode covers another.
 *
 * Exact, plus a trailing `*` as a prefix - and nothing else. No ranges, no `?`, no wildcard in the
 * middle: a pattern language is a thing to learn and to get wrong, and the three shapes people
 * actually need are a postcode, a prefix of one, and a country's whole range, which is what a country
 * place is for.
 */
export const postcodeCovers = (pattern: string, code: string): boolean => {
  const written = normalisePostcode(pattern);
  const named = normalisePostcode(code);
  if (!written || !named) return false;
  if (!written.endsWith("*")) return written === named;
  const prefix = written.slice(0, -1);
  return prefix.length > 0 && named.startsWith(prefix);
};

/**
 * Whether a place a zone covers answers a place an address names.
 *
 * The whole of the matching, and the whole of the shadow rule: a zone is shadowed when an earlier
 * zone's place covers one of its own. Two readers, one relation.
 */
export const placeCovers = (covered: ShippingPlace, named: ShippingPlace): boolean => {
  // A postcode is disjoint from the other three, in both directions: it is covered by another
  // postcode only, and it covers nothing but a postcode. Said once here rather than at each call.
  if (covered.kind === "postcode" || named.kind === "postcode") {
    if (covered.kind !== "postcode" || named.kind !== "postcode") return false;
    return postcodeCovers(covered.code, named.code);
  }
  const namedCountry = named.kind === "country" ? named.code.toUpperCase() : countryOfGovernorate(named.code);
  if (covered.kind === "governorate") {
    // A governorate covers itself and nothing narrower, because nothing narrower exists yet: a city
    // or a district would be a kind whose relation to a governorate has to be known, not assumed.
    return named.kind === "governorate" && String(covered.code) === String(named.code);
  }
  if (covered.kind === "country") {
    return namedCountry !== null && namedCountry === covered.code.toUpperCase();
  }
  // A continent, which is the only kind left.
  if (named.kind === "continent") return named.code.toUpperCase() === covered.code.toUpperCase();
  return namedCountry !== null && continentOfCountry(namedCountry) === covered.code.toUpperCase();
};

/** A place as it is stored, or null when the entry is not one this module can read. */
const readPlace = (raw: unknown): ShippingPlace | null => {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as { kind?: unknown; code?: unknown };
  if (!isShippingPlaceKind(entry.kind)) return null;
  const code =
    typeof entry.code === "string"
      ? entry.code.trim()
      : typeof entry.code === "number" && Number.isFinite(entry.code)
        ? String(entry.code)
        : "";
  if (!code) return null;
  return { kind: entry.kind, code };
};

/** The places a zone's coverage column holds, deduped, unreadable entries dropped. */
export const readPlaces = (raw: unknown): ShippingPlace[] => {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const places: ShippingPlace[] = [];
  for (const entry of raw) {
    const place = readPlace(entry);
    if (!place) continue;
    const key = placeKeyOf(place);
    if (seen.has(key)) continue;
    seen.add(key);
    places.push(place);
  }
  return places;
};

/** A governorate id list written as places - the migration, and the seed, in one function. */
export const locationsFromGovernorateIds = (ids: readonly number[] | null | undefined): ShippingPlace[] => {
  const seen = new Set<number>();
  const places: ShippingPlace[] = [];
  for (const raw of ids ?? []) {
    const id = Number(raw);
    if (!Number.isInteger(id) || seen.has(id)) continue;
    seen.add(id);
    places.push({ kind: "governorate", code: String(id) });
  }
  return places;
};

/**
 * What a zone's coverage column says, in three states rather than two.
 *
 * `places` is a row whose column holds a list this module can read - the empty list included, because a
 * zone that covers nothing says so. `absent` is a row written before zones carried places, which is the
 * one state that falls back to the carrier's ids. `unreadable` is a column that is present and holds
 * something that is not a list of places: a row no writer in this tree produces, and one whose coverage
 * nobody can state.
 *
 * The third state is separate because two readers need to tell it from an empty list: the migration
 * declines such a row rather than writing over it, and the audit's not-yet-migrated count has to hold up
 * while one exists - the count is the evidence for deleting the fallback read, and a row nobody can read
 * is the row that most needs to hold it up.
 */
export type ZoneCoverage =
  | { state: "places"; places: ShippingPlace[] }
  | { state: "absent" }
  | { state: "unreadable" };

export const readZoneCoverage = (zone: { locations?: unknown }): ZoneCoverage => {
  if (zone.locations === undefined || zone.locations === null) return { state: "absent" };
  const places = readPlaces(zone.locations);
  if (places.length === 0 && !(Array.isArray(zone.locations) && zone.locations.length === 0)) {
    return { state: "unreadable" };
  }
  return { state: "places", places };
};

/**
 * The places a zone covers, read from the column that holds them.
 *
 * `locations` wins WHENEVER IT IS PRESENT, an empty list included - and that sentence is what makes
 * the migration safe. The fallback zone covers nothing, so its list is empty on purpose; a read that
 * treated an empty list as "nothing written" and fell back to a stale `governorateIds` would price an
 * address no zone covers at the rate of a zone that was supposed to cover nothing.
 *
 * Absent (null, or the field never written) is the one state that falls back to the ids, because that
 * is a row written before zones carried places. A field that is present and unreadable - not a list,
 * or entries that are not places - is treated as covering nothing rather than as absent: a row nobody
 * wrote is not a row whose old coverage should be resurrected.
 */
export const zoneLocations = (zone: {
  locations?: unknown;
  governorateIds?: number[] | null;
}): ShippingPlace[] => {
  const coverage = readZoneCoverage({ locations: zone.locations });
  if (coverage.state === "absent") return locationsFromGovernorateIds(zone.governorateIds);
  if (coverage.state === "unreadable") return [];
  return coverage.places;
};

/**
 * The places an address names, and the governorate it resolved to.
 *
 * The country is read first and it decides whether the rest can be answered: a field that is empty
 * means Egypt, because the address form's country is not required on every path that ever wrote one,
 * and reading a missing field as "not Egypt" would refuse every order placed from one of those. A
 * country that is written has to name a country this module can turn into a code; one it cannot is
 * answered with no country place at all, which sends the address to the fallback rather than to a
 * guess.
 *
 * The governorate is the existing resolver's answer, unchanged - a name that IS one of the 27, in
 * English or Arabic, after the spellings people actually type. It is not guessed from a city inside a
 * governorate, because a wrong guess prices the order by the wrong zone and promises the wrong day.
 *
 * The declared input names only the two fields this function reads itself. The city and the street are
 * the resolver's to read, and it is handed the address rather than a narrowed copy so that there is one
 * reading of them: a second declaration here would be a promise about fields this file never touches,
 * and a wider input type than the body uses is a declaration nobody can check.
 */
export const placesFromAddress = (address: {
  country?: unknown;
  zip?: unknown;
}): {
  places: ShippingPlace[];
  governorate: { id: number; en: string } | null;
  countryCode: string | null;
} => {
  const written = normalisePlaceName(address?.country);
  const countryCode = !written
    ? "EG"
    : EGYPT_COUNTRY_NAMES.has(written)
      ? "EG"
      : normalizeCountryCode(String(address?.country ?? "").trim());

  const places: ShippingPlace[] = [];
  if (countryCode) places.push({ kind: "country", code: countryCode });
  const continent = countryCode ? continentOfCountry(countryCode) : null;
  if (continent) places.push({ kind: "continent", code: continent });

  const governorate = governorateFromAddress(address ?? {});
  if (governorate) places.push({ kind: "governorate", code: String(governorate.id) });

  const postcode = normalisePostcode(address?.zip);
  if (postcode) places.push({ kind: "postcode", code: postcode });

  return { places, governorate, countryCode };
};
