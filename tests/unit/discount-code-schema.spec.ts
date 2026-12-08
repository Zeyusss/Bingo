// A seller can cap how many times a code is used. Both limits are optional:
// leaving them out keeps the old unlimited behaviour.
import { createDiscountCodesSchema } from "../../apps/product-service/src/schemas/product.schemas";

const base = {
  public_name: "Black Friday",
  discountType: "percentage",
  discountValue: 10,
  discountCode: "BLACK10",
};

it("accepts a code with both usage limits", () => {
  const parsed = createDiscountCodesSchema.safeParse({
    ...base,
    maxUses: "100",
    perUserLimit: "2",
  });
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    expect(parsed.data.maxUses).toBe(100);
    expect(parsed.data.perUserLimit).toBe(2);
  }
});

it("leaves the limits undefined when the seller sends an empty field", () => {
  const parsed = createDiscountCodesSchema.safeParse({
    ...base,
    maxUses: "",
    perUserLimit: "",
  });
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    expect(parsed.data.maxUses).toBeUndefined();
    expect(parsed.data.perUserLimit).toBeUndefined();
  }
});

it("refuses a limit that is zero, negative or not a whole number", () => {
  for (const bad of ["0", "-3", "2.5"]) {
    expect(createDiscountCodesSchema.safeParse({ ...base, maxUses: bad }).success).toBe(false);
  }
});

it("still refuses a percentage above 100", () => {
  expect(
    createDiscountCodesSchema.safeParse({ ...base, discountValue: 120 }).success,
  ).toBe(false);
});

// A flat code is money the seller gives away, so its value has to be a whole
// piaster, the same rule a price follows. A percentage is not money, and 12.5%
// is a real discount, so the check is the type's and not the field's.
it("refuses a flat code whose value is not a whole piaster", () => {
  for (const bad of [3.333, 0.001]) {
    expect(
      createDiscountCodesSchema.safeParse({ ...base, discountType: "flat", discountValue: bad })
        .success,
    ).toBe(false);
  }
  // The refusal is about this field, so a seller is told which one.
  const parsed = createDiscountCodesSchema.safeParse({
    ...base,
    discountType: "flat",
    discountValue: 3.333,
  });
  expect(parsed.success).toBe(false);
  if (!parsed.success) {
    expect(parsed.error.issues.map((i) => i.path.join("."))).toContain("discountValue");
  }
});

it("accepts a flat value that is money, and a fractional percentage", () => {
  const flat = createDiscountCodesSchema.safeParse({
    ...base,
    discountType: "flat",
    discountValue: 25.5,
  });
  expect(flat.success).toBe(true);

  const percentage = createDiscountCodesSchema.safeParse({
    ...base,
    discountType: "percentage",
    discountValue: 12.5,
  });
  expect(percentage.success).toBe(true);
});
