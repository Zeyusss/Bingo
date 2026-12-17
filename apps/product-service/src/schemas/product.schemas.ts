import { z } from "zod/v3";
import { SLUG_PATTERN } from "@packages/utils/slug";
import {
  isPiasterAmount,
  isPriceWithinCeiling,
  PIASTER_AMOUNT_MESSAGE,
  PRICE_CEILING_MESSAGE,
} from "../utils/piaster-amount";

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f0-9]{24}$/i, "Invalid id format");

const productImageSchema = z.object({
  fileId: z.string().trim().min(1, "fileId is required"),
  file_url: z.string().url("file_url must be a valid URL"),
});

export const updateProductImagesSchema = z.object({
  images: z.array(productImageSchema).min(1, "A product needs at least one image").max(8, "At most 8 images"),
});

const tagsSchema = z
  .union([
    z.string().trim().min(1, "At least one tag is required"),
    z.array(z.string().trim().min(1)).min(1, "At least one tag is required"),
  ])
  .transform((tags) => (Array.isArray(tags) ? tags : tags.split(",")));

/** Treat empty / null / NaN as omitted (matches optional sale price field in seller UI). */
const optionalSalePrice = z.preprocess(
  (val) =>
    val === null ||
    val === undefined ||
    val === "" ||
    (typeof val === "number" && Number.isNaN(val))
      ? undefined
      : val,
  z.coerce
    .number({ invalid_type_error: "sale_price must be a number" })
    .positive("sale_price must be greater than 0")
    .refine(isPiasterAmount, `sale_price ${PIASTER_AMOUNT_MESSAGE}`)
    .refine(isPriceWithinCeiling, `sale_price ${PRICE_CEILING_MESSAGE}`)
    .optional(),
);

export const createDiscountCodesSchema = z
  .object({
    public_name: z.string().trim().min(1, "public_name is required").max(120),
    discountType: z.enum(["percentage", "flat"], {
      errorMap: () => ({
        message: 'discountType must be "percentage" or "flat"',
      }),
    }),
    discountValue: z.coerce
      .number({ invalid_type_error: "discountValue must be a number" })
      .positive("discountValue must be greater than 0"),
    discountCode: z
      .string()
      .trim()
      .min(1, "discountCode is required")
      .max(64, "discountCode is too long"),
    expiresAt: z.preprocess(
      (v) => (v === "" || v === null ? undefined : v),
      z.coerce
        .date({ invalid_type_error: "expiresAt must be a valid date" })
        .refine((d) => d.getTime() > Date.now(), "expiresAt must be in the future")
        .optional(),
    ),
    // Usage limits. Empty means unlimited, which is how every code behaved
    // before these fields existed.
    maxUses: z.preprocess(
      (v) => (v === "" || v === null || v === undefined ? undefined : v),
      z.coerce
        .number({ invalid_type_error: "maxUses must be a number" })
        .int("maxUses must be a whole number")
        .positive("maxUses must be at least 1")
        .max(1_000_000, "maxUses is too large")
        .optional(),
    ),
    perUserLimit: z.preprocess(
      (v) => (v === "" || v === null || v === undefined ? undefined : v),
      z.coerce
        .number({ invalid_type_error: "perUserLimit must be a number" })
        .int("perUserLimit must be a whole number")
        .positive("perUserLimit must be at least 1")
        .max(1_000, "perUserLimit is too large")
        .optional(),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.discountType === "percentage" && data.discountValue > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["discountValue"],
        message: "Percentage discount cannot exceed 100",
      });
    }
    // A flat code is money the seller gives away, so its value is a piaster amount
    // like a price: 3.333 is a third of a piaster nobody can pay, and it reaches
    // the buyer's total and the order's discount as a fraction. A percentage is
    // not money - 12.5% is a real discount - so the rule belongs to the type and
    // not to the field, which is why it is checked here beside the cap above.
    if (data.discountType === "flat" && !isPiasterAmount(data.discountValue)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["discountValue"],
        message: `discountValue ${PIASTER_AMOUNT_MESSAGE} for a flat code`,
      });
    }
  });

/**
 * The seller's return window, as a body value.
 *
 * Deliberately not `z.coerce.number()`: coercion turns `true` into 1 and so
 * stores a one-day return window for a client that sent a boolean, which is the
 * one input that becomes a plausible number out of something that is not a
 * number. A number typed into a form arrives as a string, and that is the only
 * conversion this field accepts. An empty string is "not set", because a form
 * that leaves the field blank sends one.
 */
export const returnWindowDaysField = z.preprocess(
  (val) => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed === "") return undefined;
      return Number.isFinite(Number(trimmed)) ? Number(trimmed) : val;
    }
    return val;
  },
  z
    .number({ invalid_type_error: "returnWindowDays must be a number" })
    .int("returnWindowDays must be a whole number")
    .min(1, "returnWindowDays must be at least 1 day")
    // 30 days, not 365. Since row 221 the gate reads this window rather than closing on
    // CASE_WINDOW_DAYS alone: the buyer's deadline is the later of the estimate + 30 days
    // and arrival + this window, so a longer window here would widen the deadline with it
    // rather than be refused. The ceiling is the seller's own cap, not a stopgap, and the
    // 180-day refund limit is what actually bounds how far the deadline can run.
    .max(30, "returnWindowDays cannot exceed 30 days")
    .optional(),
);

export const createProductSchema = z
  .object({
    title: z.string().trim().min(1, "title is required").max(200),
    short_description: z
      .string()
      .trim()
      .min(1, "short_description is required")
      .max(500),
    detailed_description: z
      .string()
      .trim()
      .min(1, "detailed_description is required"),
    warranty: z.string().trim().optional(),
    custom_specifications: z
      .union([z.record(z.unknown()), z.array(z.unknown())])
      .optional()
      .transform((v) => (Array.isArray(v) ? {} : v))
      .default({}),
    slug: z
      .string()
      .trim()
      .min(1, "slug is required")
      .max(120)
      .regex(
        // The rule lives once, in packages/utils/slug.ts. This field kept its own copy of the
        // pattern, and so did the seller's form, so a change to what a slug is had to be found in
        // three places - one of them a browser bundle. The bound above stays here: 120 characters
        // is this field's policy, not the pattern's.
        SLUG_PATTERN,
        "slug must be lowercase letters, numbers, and hyphens only",
      ),
    tags: tagsSchema,
    cash_on_delivery: z.union([z.string(), z.boolean()]).optional(),
    brand: z.string().trim().optional(),
    video_url: z
      .string()
      .url("video_url must be a valid URL")
      .optional()
      .or(z.literal("")),
    category: z.string().trim().min(1, "category is required"),
    subCategory: z.string().trim().min(1, "subCategory is required"),
    colors: z.array(z.string().trim().min(1)).optional().default([]),
    sizes: z.array(z.string().trim().min(1)).optional().default([]),
    discountCodes: z.array(objectId).optional().default([]),
    stock: z.coerce
      .number({ invalid_type_error: "stock must be a number" })
      .int("stock must be a whole number")
      .positive("stock must be greater than 0")
      .max(1_000_000, "stock is too large"),
    sale_price: optionalSalePrice,
    regular_price: z.coerce
      .number({ invalid_type_error: "regular_price must be a number" })
      .positive("regular_price must be greater than 0")
      .refine(isPiasterAmount, `regular_price ${PIASTER_AMOUNT_MESSAGE}`)
      .refine(isPriceWithinCeiling, `regular_price ${PRICE_CEILING_MESSAGE}`),
    customProperties: z
      .union([z.record(z.unknown()), z.array(z.unknown())])
      .optional()
      .transform((v) => (Array.isArray(v) ? {} : v))
      .default({}),
    images: z
      .array(z.union([productImageSchema, z.null()]))
      .transform((arr) => arr.filter(Boolean))
      .pipe(
        z.array(productImageSchema).min(1, "At least one product image is required"),
      ),
    starting_date: z.coerce.date().optional().nullable(),
    ending_date: z.coerce.date().optional().nullable(),
    // The shop's own return window, in days. Absent means the platform default,
    // which order-service's case rules apply (RETURN_WINDOW_DEFAULT_DAYS), so a
    // product created without one keeps exactly the behaviour it had before the
    // field existed.
    returnWindowDays: returnWindowDaysField,
    personalizationEnabled: z.coerce.boolean().optional().default(false),
    personalizationInstructions: z.string().optional().default(""),
    personalizationRequired: z.coerce.boolean().optional().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.sale_price !== undefined && data.sale_price > data.regular_price) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sale_price"],
        message: "sale_price cannot exceed regular_price",
      });
    }
    if (data.starting_date && data.ending_date) {
      if (data.ending_date <= data.starting_date) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["ending_date"],
          message: "ending_date must be after starting_date",
        });
      }
    }
  });

export type CreateDiscountCodesInput = z.infer<typeof createDiscountCodesSchema>;
export type CreateProductInput = z.infer<typeof createProductSchema>;
