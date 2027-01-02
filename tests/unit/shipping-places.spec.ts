// What an address names, and what a zone covers.
//
// The rule this file holds: a zone covers places, an address names places, and one relation between two
// places decides both which zone prices an address and - later - which zone is shadowed by an earlier
// one. The kinds are not equal, and the inequality is the point: a continent covers every country on it,
// a country covers every governorate in it, and a postcode is covered by nothing but another postcode.
import {
  continentOfCountry,
  countryOfGovernorate,
  locationsFromGovernorateIds,
  placeCovers,
  placesFromAddress,
  postcodeCovers,
  readZoneCoverage,
  zoneLocations,
  type ShippingPlace,
} from "@packages/utils/shipping-places";
import { SHIPPING_GOVERNORATES } from "@packages/utils/shipping-promise";

const place = (kind: ShippingPlace["kind"], code: string): ShippingPlace => ({ kind, code });

// An address as the caller has it: the whole thing, not only the fields this module reads. Handing a
// literal would fail on the extra fields, and the extra fields are the point - the resolver reads the
// city and the street, and `placesFromAddress` is handed the address rather than a narrowed copy.
const addressOf = (fields: { city?: string; street?: string; country?: string; zip?: string }) => fields;
const cairo = SHIPPING_GOVERNORATES.find((governorate) => governorate.en === "Cairo")!;

describe("the places an address names", () => {
  it("names the country, the continent, the governorate and the postcode it can be read as", () => {
    const named = placesFromAddress(addressOf({ city: "Cairo", country: "Egypt", zip: "11511" }));

    expect(named.countryCode).toBe("EG");
    expect(named.governorate?.id).toBe(cairo.id);
    expect(named.places).toEqual([
      place("country", "EG"),
      place("continent", "AF"),
      place("governorate", String(cairo.id)),
      place("postcode", "11511"),
    ]);
  });

  it("reads an empty country field as Egypt, which is the rule the resolver already had", () => {
    // The address form's country is not required on every path that ever wrote an address, and reading a
    // missing field as "not Egypt" would refuse every order placed from one of those.
    const named = placesFromAddress(addressOf({ city: "Cairo" }));

    expect(named.countryCode).toBe("EG");
    expect(named.places.some((entry) => entry.kind === "country" && entry.code === "EG")).toBe(true);
  });

  it("names a country the carrier does not serve as that country, and no governorate", () => {
    const named = placesFromAddress(addressOf({ city: "Riyadh", country: "Saudi Arabia", zip: "11564" }));

    expect(named.countryCode).toBe("SA");
    expect(named.governorate).toBeNull();
    // No continent, because this table names the countries the platform serves and nothing is guessed
    // from a name: a continent zone must not match a country nobody has decided belongs on it.
    expect(named.places).toEqual([place("country", "SA"), place("postcode", "11564")]);
  });

  it("writes no postcode place when the field is empty", () => {
    const named = placesFromAddress(addressOf({ city: "Cairo", zip: "  " }));

    expect(named.places.some((entry) => entry.kind === "postcode")).toBe(false);
  });
});

describe("how the kinds relate", () => {
  it("lets a continent cover a country and a governorate on it", () => {
    expect(placeCovers(place("continent", "AF"), place("country", "EG"))).toBe(true);
    expect(placeCovers(place("continent", "AF"), place("governorate", String(cairo.id)))).toBe(true);
    expect(placeCovers(place("continent", "AS"), place("country", "EG"))).toBe(false);
  });

  it("lets a country cover every governorate in it, and no governorate outside it", () => {
    expect(placeCovers(place("country", "EG"), place("governorate", String(cairo.id)))).toBe(true);
    expect(placeCovers(place("country", "SA"), place("governorate", String(cairo.id)))).toBe(false);
    expect(placeCovers(place("country", "EG"), place("country", "EG"))).toBe(true);
  });

  it("lets a governorate cover itself and nothing narrower", () => {
    expect(placeCovers(place("governorate", String(cairo.id)), place("governorate", String(cairo.id)))).toBe(true);
    expect(placeCovers(place("governorate", String(cairo.id)), place("governorate", "999"))).toBe(false);
    expect(placeCovers(place("governorate", String(cairo.id)), place("country", "EG"))).toBe(false);
  });

  it("covers a postcode with another postcode and with nothing else, in either direction", () => {
    // A postcode does not say which country it is in, so a country covering it would be a claim about
    // data nothing here holds - and the shadow warning would then name a zone that is not shadowed.
    expect(placeCovers(place("postcode", "11511"), place("postcode", "11511"))).toBe(true);
    expect(placeCovers(place("country", "EG"), place("postcode", "11511"))).toBe(false);
    expect(placeCovers(place("postcode", "11511"), place("country", "EG"))).toBe(false);
    expect(placeCovers(place("continent", "AF"), place("postcode", "11511"))).toBe(false);
  });

  it("names the country and continent a governorate and a country are in", () => {
    expect(countryOfGovernorate(String(cairo.id))).toBe("EG");
    expect(countryOfGovernorate("999")).toBeNull();
    expect(continentOfCountry("EG")).toBe("AF");
    expect(continentOfCountry("SA")).toBeNull();
  });
});

describe("a postcode pattern", () => {
  it("matches exactly, or by a trailing star and nothing else", () => {
    expect(postcodeCovers("11511", "11511")).toBe(true);
    expect(postcodeCovers("11511", "11512")).toBe(false);
    expect(postcodeCovers("115*", "11511")).toBe(true);
    expect(postcodeCovers("115*", "11611")).toBe(false);
    // No other wildcard, no range, no regular expression: a pattern language is a thing to get wrong,
    // and the shapes people need are a postcode, a prefix, and a whole country (which is a country place).
    expect(postcodeCovers("11*11", "11511")).toBe(false);
    expect(postcodeCovers("*", "11511")).toBe(false);
    expect(postcodeCovers("11511-11600", "11550")).toBe(false);
  });

  it("ignores the spaces a person types and the case of a letter", () => {
    expect(postcodeCovers("115 11", "11511")).toBe(true);
    expect(postcodeCovers("ab1*", "AB12")).toBe(true);
  });
});

describe("the places a zone covers", () => {
  it("reads the places a row holds", () => {
    const covered = zoneLocations({ locations: [place("governorate", "12"), place("country", "EG")] });

    expect(covered).toEqual([place("governorate", "12"), place("country", "EG")]);
  });

  it("reads the carrier's ids as places when the row holds no list of its own", () => {
    // The fallback read, and the only state that takes it: a row written before zones carried places.
    expect(zoneLocations({ governorateIds: [12, 13] })).toEqual([
      place("governorate", "12"),
      place("governorate", "13"),
    ]);
    expect(zoneLocations({ locations: null, governorateIds: [12] })).toEqual([place("governorate", "12")]);
  });

  it("prefers a present list even when it is empty, rather than the ids the row still carries", () => {
    // The sentence the migration rests on. The fallback zone covers nothing on purpose; a read that
    // treated the empty list as "nothing written" would price an address no zone covers at its rate.
    expect(zoneLocations({ locations: [], governorateIds: [12, 13] })).toEqual([]);
  });

  it("covers nothing when the field is present and is not a list of places", () => {
    // Present and unreadable is not absent: a row nobody wrote is not a row whose old coverage should be
    // resurrected, and the safe answer is the one that matches nothing rather than a stale list.
    expect(zoneLocations({ locations: "12,13", governorateIds: [12] })).toEqual([]);
    expect(zoneLocations({ locations: [{ kind: "region", code: "12" }], governorateIds: [12] })).toEqual([]);
    expect(zoneLocations({ locations: [{ kind: "governorate", code: "" }], governorateIds: [12] })).toEqual([]);
  });

  it("dedupes a list that names the same place twice, and writes ids as text", () => {
    expect(zoneLocations({ locations: [place("governorate", "12"), place("governorate", "12")] })).toEqual([
      place("governorate", "12"),
    ]);
    expect(locationsFromGovernorateIds([12, 12, 13])).toEqual([
      place("governorate", "12"),
      place("governorate", "13"),
    ]);
    expect(locationsFromGovernorateIds(null)).toEqual([]);
  });
});

describe("the three states a coverage column can be in", () => {
  it("tells a row with places from a row written before places from a row nobody can read", () => {
    // Two readers depend on the third state being its own: the migration declines that row rather than
    // writing over it, and the audit's count holds up while one exists.
    expect(readZoneCoverage({ locations: [{ kind: "governorate", code: "12" }] }).state).toBe("places");
    expect(readZoneCoverage({ locations: [] }).state).toBe("places");
    const legacy = { locations: undefined, governorateIds: [12] };
    expect(readZoneCoverage(legacy).state).toBe("absent");
    const legacyWithNull = { locations: null, governorateIds: [12] };
    expect(readZoneCoverage(legacyWithNull).state).toBe("absent");
    expect(readZoneCoverage({ locations: "12,13" }).state).toBe("unreadable");
    expect(readZoneCoverage({ locations: [{ kind: "region", code: "12" }] }).state).toBe("unreadable");
  });
});
