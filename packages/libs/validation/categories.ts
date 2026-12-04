// Product categories live in two shapes. The seller form and the buyer-facing
// filter UI send the slug ("clothing"), while products store the display name
// ("Clothing & Fashion"). Anything that filters by category has to speak both,
// or a category filter silently matches nothing.
//
// This is the single list. The API used to keep its own copy in the search
// filters handler and the UIs kept a third.

export type CategoryOption = { value: string; label: string };

export const CATEGORY_OPTIONS: CategoryOption[] = [
  { value: "clothing", label: "Clothing & Fashion" },
  { value: "jewelry", label: "Jewelry & Accessories" },
  { value: "home_decor", label: "Home Decor" },
  { value: "art", label: "Art & Collectibles" },
  { value: "toys", label: "Toys & Games" },
  { value: "craft_supplies", label: "Craft Supplies & Tools" },
  { value: "weddings", label: "Weddings & Parties" },
  { value: "bags", label: "Bags & Purses" },
  { value: "beauty", label: "Beauty & Personal Care" },
  { value: "stationery", label: "Stationery & Office" },
  { value: "vintage", label: "Vintage Items" },
  { value: "furniture", label: "Furniture & Woodwork" },
  { value: "ceramics", label: "Ceramics & Pottery" },
  { value: "candles", label: "Candles & Aromatherapy" },
  { value: "bath", label: "Bath & Body" },
  { value: "knitting", label: "Knitting & Crochet" },
  { value: "leather", label: "Leather Goods" },
  { value: "pet_supplies", label: "Pet Supplies" },
  { value: "digital", label: "Digital Downloads" },
  { value: "food", label: "Homemade Food & Treats" },
  { value: "plants", label: "Plants & Gardening" },
  { value: "glass", label: "Glass Art" },
  { value: "seasonal", label: "Seasonal & Holiday Items" },
  { value: "calligraphy", label: "Calligraphy & Lettering" },
  { value: "metalwork", label: "Metal Work" },
];

const normalize = (value: string) => value.trim().toLowerCase();

const slugToLabel = new Map<string, string>();
const labelToLabel = new Map<string, string>();
const squashedToLabel = new Map<string, string>();
for (const option of CATEGORY_OPTIONS) {
  slugToLabel.set(normalize(option.value), option.label);
  labelToLabel.set(normalize(option.label), option.label);
  // "clothing & fashion" and "clothing and fashion" should both land on the
  // stored label; ampersands are typed both ways.
  squashedToLabel.set(normalize(option.label).replace(/\s*&\s*/g, " and "), option.label);
}

// Turn whatever the client sent into the values products actually store.
// Unknown values are passed through unchanged: a seller can type a category
// that is not on the list, and filtering for it must still work.
export const resolveCategoryValues = (input: unknown): string[] => {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(",")
      : [];

  const resolved: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = normalize(item);
    if (!key) continue;
    const label =
      slugToLabel.get(key) ??
      labelToLabel.get(key) ??
      squashedToLabel.get(key.replace(/\s*&\s*/g, " and ")) ??
      item.trim();
    if (!resolved.includes(label)) resolved.push(label);
  }
  return resolved;
};

// The slug for a stored category, when the stored value is one of ours. Used
// where the client needs to compare a product's category with a filter value.
export const categorySlugFor = (storedCategory: string): string | null => {
  const label = labelToLabel.get(normalize(storedCategory));
  if (!label) return null;
  return CATEGORY_OPTIONS.find((option) => option.label === label)?.value ?? null;
};
