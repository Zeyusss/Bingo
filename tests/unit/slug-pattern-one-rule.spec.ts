// One slug rule, three places that validate with it.
//
// The pattern was written out three times: packages/utils/slug.ts, the product-service schema the
// API validates with, and the seller's create-product form. Every copy is length-bounded, so this
// was never a ReDoS - it was three rules that could drift, one of them shipped to a browser, where
// a change to what a slug is has to be found in all three.
//
// The case drives the same table through all three rather than grepping for a literal regex: a
// grep passes while one of them disagrees, which is the drift this is about.
import { SLUG_PATTERN } from "../../packages/utils/slug";
import { createProductSchema } from "../../apps/product-service/src/schemas/product.schemas";
import { SLUG_FIELD_RULE } from "../../apps/seller-ui/src/shared/validation/slug-field";

const GOOD = ["a", "nile-crafts", "shop2", "a1-b2-c3"];
const BAD = ["", "Nile-Crafts", "nile crafts", "-nile", "nile-", "nile--crafts", "nile_crafts", "nile."];

// The schema is an object with a superRefine on it, so the field is reached through the inner
// object rather than off the top. Either accessor answers; the fallback covers a zod version that
// renames the wrapper.
const slugField: { safeParse: (v: unknown) => { success: boolean } } =
  (createProductSchema as any)._def?.schema?.shape?.slug ??
  (createProductSchema as any).innerType?.().shape?.slug;

const schemaSays = (slug: string): boolean => slugField.safeParse(slug).success;

const formSays = (slug: string): boolean => SLUG_FIELD_RULE.value.test(slug);

describe("the slug rule", () => {
  it("is one pattern, and the form and the API both validate with it", () => {
    expect(SLUG_FIELD_RULE.value).toBe(SLUG_PATTERN);
  });

  it("accepts the same slugs in the shared rule, the form and the API", () => {
    for (const slug of GOOD) {
      expect(SLUG_PATTERN.test(slug)).toBe(true);
      expect(formSays(slug)).toBe(true);
      expect(schemaSays(slug)).toBe(true);
    }
  });

  it("refuses the same slugs in the shared rule, the form and the API", () => {
    for (const slug of BAD) {
      expect(SLUG_PATTERN.test(slug)).toBe(false);
      expect(formSays(slug)).toBe(false);
      expect(schemaSays(slug)).toBe(false);
    }
  });

  it("keeps the two lengths where they were, because they are policy rather than the rule", () => {
    // 51 characters: the form's own maxLength is 50, the API's max is 120, and the pattern has no
    // opinion. A slug this long is valid to the rule and to the API, and refused by the form's
    // length - which is a decision about numbers, not about what a slug is.
    const fiftyOne = "a".repeat(51);
    expect(SLUG_PATTERN.test(fiftyOne)).toBe(true);
    expect(schemaSays(fiftyOne)).toBe(true);
    // And the API's own bound still bites where the pattern does not.
    expect(schemaSays("a".repeat(121))).toBe(false);
  });
});
