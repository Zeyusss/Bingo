// The slug rule the create-product form validates with.
//
// The pattern is imported rather than retyped. It was written out three times - once here, once in
// packages/utils/slug.ts, once in the product-service schema the API validates with - so a change
// to what a slug is had to be found in three places, one of them a browser bundle, and the two
// validators could disagree about a slug the seller then saw refused after submitting.
//
// The lengths are not part of the rule and stay where they are: this form asks for 3 to 50
// characters, the API caps at 120. A slug that passes here can still be refused there at 51, and
// that gap is a decision about numbers rather than about the pattern.
import { SLUG_PATTERN } from "@packages/utils/slug";

export const SLUG_FIELD_RULE = {
  value: SLUG_PATTERN,
  message: "Only lowercase letters, numbers, hyphens allowed",
} as const;
