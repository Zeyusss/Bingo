// Order service copy of the variant key builder. Each app carries its own copy
// (product-service and user-ui do the same) rather than importing another app's
// source into this bundle.
//
// A cart line is one product in one variant. The variant is the buyer's choice
// of the options the seller listed on the product (sizes and colors), and it is
// reduced to a canonical string so the same choice always makes the same key:
// "color=Red|size=M". A product with no sizes or colors has the key "", which
// is also what every cart line written before variants existed carries.
//
// Stock is still counted per product. The key says which variant a buyer wants
// in the cart, not how many of that variant exist.

export const VARIANT_OPTION_NAMES = ["color", "size"] as const;
export type VariantOptionName = (typeof VARIANT_OPTION_NAMES)[number];
export type VariantOptions = Partial<Record<VariantOptionName, string>>;

export const MAX_VARIANT_KEY_LENGTH = 256;

export interface VariantProductShape {
  sizes?: string[] | null;
  colors?: string[] | null;
}

export type VariantResult =
  | { ok: true; key: string; options: VariantOptions }
  | { ok: false; message: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Check what the buyer picked against what the product offers and return the
 * canonical key. Everything the product offers must be picked, and nothing it
 * does not offer may be sent. An empty string or null counts as "not picked".
 */
export function resolveVariant(
  product: VariantProductShape,
  raw: unknown,
): VariantResult {
  if (raw != null && !isPlainObject(raw)) {
    return { ok: false, message: "Selected options must be an object." };
  }
  const input = raw ?? {};

  for (const name of Object.keys(input)) {
    if (!(VARIANT_OPTION_NAMES as readonly string[]).includes(name)) {
      return { ok: false, message: `Unknown option "${name}".` };
    }
  }

  const offered: Record<VariantOptionName, string[]> = {
    color: product.colors ?? [],
    size: product.sizes ?? [],
  };

  const options: VariantOptions = {};
  for (const name of VARIANT_OPTION_NAMES) {
    const value = input[name];
    if (value != null && typeof value !== "string") {
      return { ok: false, message: `The ${name} must be text.` };
    }
    const picked = typeof value === "string" ? value.trim() : "";
    const choices = offered[name];

    if (picked === "") {
      if (choices.length > 0) {
        return { ok: false, message: `Choose a ${name} for this product.` };
      }
      continue;
    }
    if (choices.length === 0) {
      return { ok: false, message: `This product has no ${name} options.` };
    }
    if (!choices.includes(picked)) {
      return { ok: false, message: `"${picked}" is not an available ${name} for this product.` };
    }
    options[name] = picked;
  }

  const key = VARIANT_OPTION_NAMES.flatMap((name) => {
    const value = options[name];
    return value === undefined ? [] : [`${name}=${encodeURIComponent(value)}`];
  }).join("|");

  if (key.length > MAX_VARIANT_KEY_LENGTH) {
    return { ok: false, message: "Selected options are too long." };
  }
  return { ok: true, key, options };
}

/**
 * Read a variant key that a client sends back to name an existing line. It is
 * taken verbatim, never rebuilt from options, so a line whose product later
 * changed its sizes can still be updated and removed.
 */
export function parseLineKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.length <= MAX_VARIANT_KEY_LENGTH ? value : null;
}
