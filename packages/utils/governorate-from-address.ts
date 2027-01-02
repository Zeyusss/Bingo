// Which governorate an order is going to, read from the address a buyer typed.
//
// The address is free text: a name, a street, a city, a postcode and a country, and no field that
// says "governorate". The carrier's table is keyed by governorate, so the checkout has to answer
// this question or it cannot price the order - and the answer decides two things at once, the fee
// and the promise.
//
// The rule is deliberately narrow: a name matches when it IS one of the 27, in English or Arabic,
// after normalising the spellings a person actually types. It does not guess from a city inside a
// governorate ("Damanhour" is in Gharbia, "6th of October" is in Giza): a guess that is wrong prices
// the order by the wrong zone and promises the wrong day, and the buyer is the one who finds out.
// An address this cannot read is answered with null, and the checkout refuses the order saying which
// field to fix - the same direction as an unpriced zone, and for the same reason.
import { SHIPPING_GOVERNORATES } from "./shipping-promise";

/**
 * The spellings that are the same governorate.
 *
 * Every entry is a name people write for a governorate whose official English spelling differs from
 * the one the carrier's table uses. Nothing here is a city: a city would make this a lookup of
 * Egypt's geography, which is a different and much larger thing than reading a field.
 */
/**
 * The spellings of Egypt a country field may carry. Empty means Egypt; anything written and not in
 * here is a destination the carrier's table does not cover.
 */
export const EGYPT_COUNTRY_NAMES = new Set(["egypt", "eg", "egp", "misr", "masr", "مصر"]);

const ALIASES: Record<string, string> = {
  "elbeheira": "Beheira",
  "behera": "Beheira",
  "elbehera": "Beheira",
  "menofia": "Menoufia",
  "monufia": "Menoufia",
  "elmenoufia": "Menoufia",
  "assiut": "Asyut",
  "assuit": "Asyut",
  "asyout": "Asyut",
  "qina": "Qena",
  "kena": "Qena",
  "luxor": "Luxor",
  "elqalyubia": "Qalyubia",
  "kalyubia": "Qalyubia",
  "qaliubia": "Qalyubia",
  "sharkia": "Sharqia",
  "elsharkia": "Sharqia",
  "sharqiya": "Sharqia",
  "gharbiya": "Gharbia",
  "elgharbia": "Gharbia",
  "dakahleya": "Dakahlia",
  "daqahlia": "Dakahlia",
  "elkalyoubia": "Qalyubia",
  "kafrelsheikh": "Kafr El-Sheikh",
  "kafrelshiekh": "Kafr El-Sheikh",
  "kafralsheikh": "Kafr El-Sheikh",
  "portsaid": "Port Said",
  "borsaid": "Port Said",
  "boursaid": "Port Said",
  "sinai": "North Sinai",
  "northsinai": "North Sinai",
  "southsinai": "South Sinai",
  "redsea": "Red Sea",
  "newvalley": "New Valley",
  "wadigedid": "New Valley",
  "elwadielgedid": "New Valley",
  "matrouh": "Matrouh",
  "matruh": "Matrouh",
  "marsamatrouh": "Matrouh",
  "fayoum": "Fayoum",
  "fayyum": "Fayoum",
  "benisuef": "Beni Suef",
  "banisuef": "Beni Suef",
  "beniswaif": "Beni Suef",
  "minia": "Minya",
  "menia": "Minya",
  "sohag": "Sohag",
  "suhag": "Sohag",
  "ismailiya": "Ismailia",
  "ismailia": "Ismailia",
  "damietta": "Damietta",
  "dumyat": "Damietta",
};

/**
 * A place name reduced to what two spellings of it agree on.
 *
 * Lowercased, Arabic diacritics and tatweel removed, the alef and ya and ta-marbuta variants folded
 * to one form each, and everything that is not a letter or a digit dropped - so "Kafr El-Sheikh",
 * "kafr el sheikh" and "كفر الشيخ" all arrive as one string, and the word "Governorate" or
 * "محافظة" in front of a name does not change which name it is.
 */
export const normalisePlaceName = (value: unknown): string =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/محافظه/g, "")
    .replace(/governorate/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");

const BY_NAME = new Map<string, { id: number; en: string }>();
for (const governorate of SHIPPING_GOVERNORATES) {
  BY_NAME.set(normalisePlaceName(governorate.en), governorate);
  BY_NAME.set(normalisePlaceName(governorate.ar), governorate);
}
const ALIAS_TO_EN = new Map<string, { id: number; en: string }>();
for (const [alias, en] of Object.entries(ALIASES)) {
  const found = SHIPPING_GOVERNORATES.find((governorate) => governorate.en === en);
  if (found) ALIAS_TO_EN.set(normalisePlaceName(alias), found);
}

/**
 * The governorate an address field names, or null when it names none this platform serves.
 *
 * `city` is the field that answers in practice; `street` is read after it because a buyer who lives
 * in a city named after another governorate writes the governorate there. Both are asked the same
 * question, and the first answer wins - there is no scoring, because a field that half-matches is a
 * field this cannot read.
 */
export const governorateFromAddress = (address: {
  city?: unknown;
  street?: unknown;
  country?: unknown;
}): { id: number; en: string } | null => {
  // The country decides whether this question has an answer at all, so it is read before the fields
  // that name a governorate. Without this, a Saudi address whose city field said "Cairo" - a street
  // name, a district, a typo - would price a domestic delivery and promise a domestic day for a
  // parcel leaving the country. The table is Egypt Post's and covers Egypt; anything else is a
  // destination this checkout cannot price, which the caller answers with a refusal rather than a
  // figure.
  //
  // Absent or empty means Egypt rather than "unknown": the address form's country field is not
  // required on every path that has ever written an address, and reading a missing field as "not
  // Egypt" would refuse every order placed from one of those. A country that IS written has to name
  // Egypt.
  const country = normalisePlaceName(address?.country);
  if (country && !EGYPT_COUNTRY_NAMES.has(country)) return null;
  for (const field of [address?.city, address?.street]) {
    const normalised = normalisePlaceName(field);
    if (!normalised) continue;
    const exact = BY_NAME.get(normalised);
    if (exact) return { id: exact.id, en: exact.en };
    const alias = ALIAS_TO_EN.get(normalised);
    if (alias) return { id: alias.id, en: alias.en };
    // A city field often carries the governorate with something after it ("Nasr City, Cairo").
    // Read only when a name appears as a whole segment of the field, so "New Cairo" does not answer
    // Cairo by substring - the segment rule keeps this from matching inside a longer word.
    for (const segment of String(field ?? "").split(/[,،/|-]/)) {
      const part = normalisePlaceName(segment);
      if (!part) continue;
      const bySegment = BY_NAME.get(part) ?? ALIAS_TO_EN.get(part);
      if (bySegment) return { id: bySegment.id, en: bySegment.en };
    }
  }
  return null;
};
