// The requests table names a payout rail once.
//
// A withdrawal freezes `methodMasked` when it is requested, and some frozen strings carry the type
// word themselves: the row reads "Vodafone Cash · vodafone •••• 5678", the rail capitalised once by
// the display name and again inside the mask. This is the screen a seller opens to check where their
// money went, so the repetition is not cosmetic - it is the one column that answers the question.
//
// The stored string is not touched. #1466 kept it deliberately: for a rail the product has retired
// it is the only truth left. The screen is what stops repeating itself.
import { destinationNameOf, requestMaskWithoutRail } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

// The expression the requests table renders at withdrawals/page.tsx:2149, kept in one place here so
// the case is about the line on screen rather than about the helper in isolation.
const cell = (row: { methodType?: string | null; methodMasked?: string | null }) =>
  row.methodType
    ? `${destinationNameOf(row.methodType)} \u00b7 ${requestMaskWithoutRail(row.methodType, row.methodMasked) || "\u2014"}`
    : (row.methodMasked ?? "\u2014");

it("takes the rail's own token off the front of a mask that carries it", () => {
  expect(requestMaskWithoutRail("vodafone", "vodafone •••• 5678")).toBe("•••• 5678");
  expect(requestMaskWithoutRail("vodafone", "Vodafone •••• 5678")).toBe("•••• 5678");
  expect(requestMaskWithoutRail("vodafone", "vodafone-•••• 5678")).toBe("•••• 5678");
  expect(requestMaskWithoutRail("vodafone", "vodafone: •••• 5678")).toBe("•••• 5678");
});

it("leaves a mask that does not begin with the token exactly as stored", () => {
  expect(requestMaskWithoutRail("vodafone", "•••• 5678")).toBe("•••• 5678");
  expect(requestMaskWithoutRail("vodafone", "etisalat •••• 5678")).toBe("etisalat •••• 5678");
  expect(requestMaskWithoutRail("vodafone", "vodafoneish •••• 1")).toBe("vodafoneish •••• 1");
  expect(requestMaskWithoutRail("vodafone", "")).toBe("");
  expect(requestMaskWithoutRail("vodafone", null)).toBe("");
  expect(requestMaskWithoutRail(null, "vodafone •••• 5678")).toBe("vodafone •••• 5678");
});

// The trap the row named, and the decision it forced. A mask frozen from an older vocabulary leads
// with a word the current enum no longer uses: the live rows carry "stripe" before the bullets while
// the enum's type for that rail is "stripe_connect". So the rule matches the type OR its first
// underscore-separated segment - the name is the first segment, the rest is the qualifier - and
// nothing wider: with any segment, a mask beginning "cash" on vodafone_cash would lose a word that is
// half a name rather than one.
it("takes an older name for the same rail off the front, by the type's first segment", () => {
  expect(requestMaskWithoutRail("stripe_connect", "stripe \u2022\u2022\u2022\u2022 4242")).toBe("\u2022\u2022\u2022\u2022 4242");
  expect(requestMaskWithoutRail("vodafone_cash", "vodafone \u2022\u2022\u2022\u2022 5678")).toBe("\u2022\u2022\u2022\u2022 5678");
  // The qualifier alone is not the name, and stripping it would be editing the record.
  expect(requestMaskWithoutRail("vodafone_cash", "cash \u2022\u2022\u2022\u2022 1234")).toBe("cash \u2022\u2022\u2022\u2022 1234");
  // A leading word that matches nothing in the type - the retired-rail case - stays exactly as stored.
  expect(requestMaskWithoutRail("stripe_connect", "paypal \u2022\u2022\u2022\u2022 4242")).toBe("paypal \u2022\u2022\u2022\u2022 4242");
});

it("renders the row's rail once, which is the line the seller reads", () => {
  expect(cell({ methodType: "vodafone", methodMasked: "vodafone \u2022\u2022\u2022\u2022 5678" })).toBe(
    "Vodafone Cash \u00b7 \u2022\u2022\u2022\u2022 5678",
  );
  // The same row before the change read "Vodafone Cash \u00b7 vodafone \u2022\u2022\u2022\u2022 5678": the rail named twice
  // in the column that answers where the money went.
  expect(cell({ methodType: "vodafone", methodMasked: "vodafone \u2022\u2022\u2022\u2022 5678" })).not.toContain(
    "\u00b7 vodafone",
  );
});

it("leaves a row whose mask is already just the account", () => {
  expect(cell({ methodType: "vodafone", methodMasked: "\u2022\u2022\u2022\u2022 9999" })).toBe(
    "Vodafone Cash \u00b7 \u2022\u2022\u2022\u2022 9999",
  );
});

// The shape the live rows actually carry, and the reason the case-fold matters: the four duplicated
// rows are methodType "vodafone_cash" with a mask frozen as "Vodafone ****5678" - capital V, and
// ASCII asterisks rather than the U+2022 bullets the current stack writes. Two mask formats from two
// fixture eras, and the strip must not care which: it matches the name, not the punctuation.
//
// "vodafone_cash" is also not a value in DESTINATION_TYPES (the enum's live word is "vodafone"), so
// the display name falls back to the type with its underscores spaced. The row reads
// "vodafone cash <middot> ****5678": the rail named once, in the fallback's words.
it("strips the capitalised older name on a type outside the enum, whatever the mask's punctuation", () => {
  expect(requestMaskWithoutRail("vodafone_cash", "Vodafone ****5678")).toBe("****5678");
  expect(requestMaskWithoutRail("vodafone_cash", "Vodafone \u2022\u2022\u2022\u2022 5678")).toBe("\u2022\u2022\u2022\u2022 5678");
  expect(cell({ methodType: "vodafone_cash", methodMasked: "Vodafone ****5678" })).toBe(
    "vodafone cash \u00b7 ****5678",
  );
});
