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

// The trap the row named, measured rather than assumed. A mask frozen from an older vocabulary can
// lead with a word the current enum no longer uses: the live rows carry "stripe •••• 4242" while the
// enum's type for that rail is "stripe_connect". The rule compares the type token, so this mask is
// returned unchanged and the line still reads "Stripe Connect · stripe •••• 4242".
//
// This case records the gap rather than accepting it silently: if the decision is to strip a token
// that is a leading segment of the type, this expectation is the one that changes.
it("leaves a mask whose leading word is an older name for the same rail", () => {
  expect(requestMaskWithoutRail("stripe_connect", "stripe •••• 4242")).toBe("stripe •••• 4242");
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
