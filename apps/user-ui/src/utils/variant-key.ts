// The cart holds one line per product and variant. The server builds the
// canonical variant key (apps/product-service/src/utils/variant-key.ts) and
// sends it back on every cart line. This builds the same key for a line the
// browser has to name before the server has answered, and a spec keeps the two
// in step. Options the product does not have are simply absent.

type OptionValue = string | null | undefined;

export type SelectedOptions = { color?: OptionValue; size?: OptionValue };

export const variantKeyOf = (options?: SelectedOptions | null): string =>
  (["color", "size"] as const)
    .flatMap((name) => {
      const value = options?.[name];
      const picked = typeof value === "string" ? value.trim() : "";
      return picked === "" ? [] : [`${name}=${encodeURIComponent(picked)}`];
    })
    .join("|");

type Line = { id: string; variantKey?: string; selectedOptions?: SelectedOptions | null };

/** The key of a cart line: the server's when it sent one, else built from its options. */
export const lineKeyOf = (line: Line): string =>
  line.variantKey ?? variantKeyOf(line.selectedOptions);

/** True when the line is this product in this variant. */
export const isLine = (line: Line, productId: string, variantKey: string): boolean =>
  line.id === productId && lineKeyOf(line) === variantKey;
