// Which governorate an address is going to. The answer decides the fee and the promise, so a guess
// here is money and time promised on a field nobody checked.
import {
  governorateFromAddress,
  normalisePlaceName,
} from "@packages/utils/governorate-from-address";
import { SHIPPING_GOVERNORATES } from "@packages/utils/shipping-promise";

const idOf = (en: string) => SHIPPING_GOVERNORATES.find((g) => g.en === en)!.id;

describe("the place-name normaliser", () => {
  it("folds the spellings people actually type", () => {
    expect(normalisePlaceName("Kafr El-Sheikh")).toBe(normalisePlaceName("kafr el sheikh"));
    expect(normalisePlaceName("القاهرة")).toBe(normalisePlaceName("القاهره"));
    expect(normalisePlaceName("Cairo Governorate")).toBe(normalisePlaceName("cairo"));
    expect(normalisePlaceName("محافظة القاهرة")).toBe(normalisePlaceName("القاهره"));
  });
});

describe("reading the governorate from an address", () => {
  it("reads an English name from the city", () => {
    expect(governorateFromAddress({ city: "Aswan" })).toEqual({ id: idOf("Aswan"), en: "Aswan" });
  });

  it("reads an Arabic name from the city", () => {
    expect(governorateFromAddress({ city: "الاسكندريه" })).toEqual({
      id: idOf("Alexandria"),
      en: "Alexandria",
    });
  });

  it("reads the spelling variants a person types", () => {
    expect(governorateFromAddress({ city: "Assiut" })?.en).toBe("Asyut");
    expect(governorateFromAddress({ city: "El Beheira" })?.en).toBe("Beheira");
    expect(governorateFromAddress({ city: "Menofia" })?.en).toBe("Menoufia");
  });

  it("reads the governorate out of a compound city field", () => {
    // "Nasr City, Cairo" is a Cairo address and the segment rule is what sees it.
    expect(governorateFromAddress({ city: "Nasr City, Cairo" })?.en).toBe("Cairo");
    expect(governorateFromAddress({ city: "سموحة، الإسكندرية" })?.en).toBe("Alexandria");
  });

  it("does not answer a governorate from a substring of a longer word", () => {
    // "New Cairo" is a district of Cairo governorate, and "Cairo" inside it is not the answer to a
    // different question - but more importantly a substring rule would answer Cairo for a field that
    // names something else entirely, like "Cairoks". Null is the honest answer for a field it cannot
    // read, and the checkout refuses rather than pricing the order on a guess.
    expect(governorateFromAddress({ city: "Cairoks" })).toBeNull();
  });

  it("falls back to the street only when the city answers nothing", () => {
    expect(governorateFromAddress({ city: "Some Village", street: "Aswan" })?.en).toBe("Aswan");
    // And the city wins when both answer: the city is the field that names the destination.
    expect(governorateFromAddress({ city: "Giza", street: "Aswan" })?.en).toBe("Giza");
  });

  it("answers nothing for a field it cannot read, rather than guessing a zone", () => {
    expect(governorateFromAddress({ city: "Damanhour" })).toBeNull();
    expect(governorateFromAddress({ city: "" })).toBeNull();
    expect(governorateFromAddress({})).toBeNull();
  });
});

describe("a country that is not Egypt", () => {
  it("answers nothing, so the checkout refuses instead of pricing a domestic delivery", () => {
    // The table is Egypt Post's. A city field saying "Cairo" on a Saudi address is a street, a
    // district or a typo - reading it as a governorate would price the parcel by the wrong zone and
    // promise a domestic day for something leaving the country.
    expect(governorateFromAddress({ city: "Cairo", country: "Saudi Arabia" })).toBeNull();
    expect(governorateFromAddress({ city: "Alexandria", country: "United Arab Emirates" })).toBeNull();
  });

  it("accepts Egypt in the spellings a form or a person writes", () => {
    for (const country of ["Egypt", "egypt", "EG", "مصر", ""]) {
      expect(governorateFromAddress({ city: "Cairo", country })).toEqual({ id: 1, en: "Cairo" });
    }
  });

  it("reads a missing country as Egypt rather than as unknown", () => {
    // Every address written before the country field existed, and every path that leaves it out,
    // would otherwise be refused. Absent is not a claim about geography.
    expect(governorateFromAddress({ city: "Giza" })).not.toBeNull();
    expect(governorateFromAddress({ city: "Giza", country: null })).not.toBeNull();
  });
});
