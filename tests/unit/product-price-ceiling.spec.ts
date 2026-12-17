// A price has to be payable, and it also has to be plausible: the piaster check asks only
// whether the figure survives conversion to piastres, so the only ceiling it left was the
// largest double whose hundredfold is still finite. A seller could list at any magnitude the
// float carries, and quantity times price summed raw overflows the cart into Infinity.
import {
  isPiasterAmount,
  isPriceWithinCeiling,
  MAX_UNIT_PRICE_EGP,
  PRICE_CEILING_MESSAGE,
} from "../../apps/product-service/src/utils/piaster-amount";
import { createProductSchema } from "../../apps/product-service/src/schemas/product.schemas";
import { checkProductUpdate } from "../../apps/product-service/src/utils/check-product-update";

const product = (over: Record<string, unknown> = {}) => ({
  title: "A product",
  stock: "10",
  regular_price: "100",
  ...over,
});

describe("the price ceiling", () => {
  it("accepts the ceiling and refuses a piaster above it", () => {
    expect(isPriceWithinCeiling(MAX_UNIT_PRICE_EGP)).toBe(true);
    expect(isPriceWithinCeiling(MAX_UNIT_PRICE_EGP + 0.01)).toBe(false);
    // A price the float carries and a piaster check passes is exactly what the old shape
    // admitted, so the ceiling is asserted against a figure that is whole in piasters.
    expect(isPiasterAmount(1e12)).toBe(true);
    expect(isPriceWithinCeiling(1e12)).toBe(false);
    expect(isPriceWithinCeiling(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("keeps the worst legitimate total inside the exactly-representable range", () => {
    // The ceiling's reason, asserted rather than asserted-about: the stock cap is 1e6 units,
    // so 1e6 units at the ceiling is the worst total the marketplace can produce, and it has
    // to stay an integer a double represents exactly rather than merely a finite one.
    const worstPiastres = 1_000_000 * MAX_UNIT_PRICE_EGP * 100;
    expect(worstPiastres).toBe(1e14);
    expect(Number.isSafeInteger(worstPiastres)).toBe(true);
    // One order of magnitude past it is where a raw sum stops being exact, which is the line
    // the ceiling keeps the data on the near side of.
    expect(Number.isSafeInteger(1e16)).toBe(false);
  });

  it("refuses a price above the ceiling on the create path, and names the ceiling", () => {
    const refused = createProductSchema.safeParse(product({ regular_price: String(MAX_UNIT_PRICE_EGP + 1) }));
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).toContain(PRICE_CEILING_MESSAGE);
    // The ceiling is what is asserted, not the rest of the schema: at the ceiling price this
    // message must not be among the issues, whatever else the minimal body is missing.
    const accepted = createProductSchema.safeParse(product({ regular_price: String(MAX_UNIT_PRICE_EGP) }));
    const ceilingIssues = (accepted.error?.issues ?? []).filter((issue) =>
      String(issue.message).includes(PRICE_CEILING_MESSAGE),
    );
    expect(ceilingIssues).toHaveLength(0);
  });

  it("refuses a sale price above the ceiling on the edit path, and names the ceiling", () => {
    const existing = { regular_price: 100, sale_price: 100, stock: 10 } as any;
    expect(checkProductUpdate({ sale_price: String(MAX_UNIT_PRICE_EGP + 1) } as any, existing)).toContain(
      PRICE_CEILING_MESSAGE,
    );
    expect(checkProductUpdate({ regular_price: String(MAX_UNIT_PRICE_EGP + 1) } as any, existing)).toContain(
      PRICE_CEILING_MESSAGE,
    );
    expect(checkProductUpdate({ regular_price: "100" } as any, existing)).toBeNull();
  });

  it("refuses a sale price above the ceiling beside a regular price inside it", () => {
    // The create-side half of the ceiling, on its own: the regular price is legal and the sale
    // price beside it is not, which is the shape a seller reaches by editing one field. Removing
    // the sale_price refine at product.schemas.ts:44 leaves the other four cases green, so without
    // this one that refine is unpinned.
    const refused = createProductSchema.safeParse(
      product({ regular_price: "100", sale_price: String(MAX_UNIT_PRICE_EGP + 1) }),
    );
    expect(refused.success).toBe(false);
    const messages = (refused.error?.issues ?? []).map((issue) => String(issue.message));
    expect(messages.some((message) => message.startsWith("sale_price") && message.includes(PRICE_CEILING_MESSAGE))).toBe(true);
    // And the same body with a legal sale price carries no ceiling issue at all.
    const accepted = createProductSchema.safeParse(product({ regular_price: "100", sale_price: "50" }));
    expect(
      (accepted.error?.issues ?? []).filter((issue) => String(issue.message).includes(PRICE_CEILING_MESSAGE)),
    ).toHaveLength(0);
  });
});
