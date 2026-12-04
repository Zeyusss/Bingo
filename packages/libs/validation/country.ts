// Sellers pick their country by name in the signup form ("Egypt"). Stripe wants
// an ISO 3166-1 alpha-2 code ("EG") and rejects anything else, so every Connect
// account creation failed and no seller could ever take card payments.
//
// Names come from Intl.DisplayNames rather than a hand-kept table, so the mapping
// follows the runtime's CLDR data instead of drifting.

const display = new Intl.DisplayNames(["en"], { type: "region" });

// Unassigned two-letter combinations come back as the code itself, or as
// "Unknown Region" on newer ICU data. Neither is a country.
const regionName = (code: string): string | null => {
  let name: string | undefined;
  try {
    name = display.of(code);
  } catch {
    return null;
  }
  if (!name || name === code || /^unknown/i.test(name)) return null;
  return name;
};

let nameToCode: Map<string, string> | null = null;

const buildNameIndex = () => {
  const index = new Map<string, string>();
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of letters) {
    for (const b of letters) {
      const code = a + b;
      const name = regionName(code);
      if (!name) continue;
      index.set(name.toLowerCase(), code);
    }
  }
  return index;
};

/**
 * Turn a country as a seller typed or picked it into an ISO alpha-2 code.
 * Accepts a code ("EG", "eg") or an English country name ("Egypt").
 * Returns null when the value names no country.
 */
export const normalizeCountryCode = (input?: string | null): string | null => {
  if (!input) return null;
  const value = String(input).trim();
  if (!value) return null;

  if (/^[A-Za-z]{2}$/.test(value)) {
    const code = value.toUpperCase();
    return regionName(code) ? code : null;
  }

  nameToCode = nameToCode ?? buildNameIndex();
  return nameToCode.get(value.toLowerCase()) ?? null;
};

export const countryNameFor = (code?: string | null): string => {
  if (!code) return "";
  return regionName(code.toUpperCase()) ?? code;
};

/**
 * Countries Stripe lets a platform create Connect accounts in.
 * Source: Stripe's "Connect supported countries" list. Anything missing here is
 * a country Stripe cannot pay out to, and asking it to create the account fails
 * with an opaque error, so we say so up front instead.
 */
export const STRIPE_CONNECT_COUNTRIES = new Set([
  "AE", "AT", "AU", "BE", "BG", "BR", "CA", "CH", "CY", "CZ", "DE", "DK",
  "EE", "ES", "FI", "FR", "GB", "GI", "GR", "HK", "HR", "HU", "IE", "IL",
  "IN", "IT", "JP", "LI", "LT", "LU", "LV", "MT", "MX", "MY", "NL", "NO",
  "NZ", "PL", "PT", "RO", "SE", "SG", "SI", "SK", "TH", "US",
]);
