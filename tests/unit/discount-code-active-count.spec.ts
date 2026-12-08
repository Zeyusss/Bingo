// Row 426. The seller's discount-codes page printed `discountCodes.length` as "N
// active codes" and disabled Create at eight, while the endpoint returns every code
// the seller has - expired ones and used-up ones included. Eight dead codes read as
// eight active ones, blocked the seller from creating a live code, and none of them
// could be redeemed. The rows themselves were honest ("Expired", "3 of 3 used"); the
// number above them and the cap under them were not.
//
// The rule the count now uses is the checkout's own: order-service's resolve-coupon
// refuses an `expiresAt` in the past and a code whose `maxUses` are spent.
import fs from "fs";
import path from "path";
import {
  MAX_ACTIVE_DISCOUNT_CODES,
  canCreateDiscountCode,
  isDiscountCodeActive,
  summarizeDiscountCodes,
  type DiscountCodeLiveness,
} from "@packages/utils/discount-code";

const NOW = new Date("2026-12-06T18:00:00.000Z").getTime();
const past = "2026-11-01T00:00:00.000Z";
const future = "2027-01-01T00:00:00.000Z";

const code = (over: Partial<DiscountCodeLiveness> = {}): DiscountCodeLiveness => ({
  discountType: "percentage",
  expiresAt: null,
  maxUses: null,
  usedCount: 0,
  ...over,
});

it("counts an expired code as not active", () => {
  expect(isDiscountCodeActive(code({ expiresAt: past }), NOW)).toBe(false);
  expect(isDiscountCodeActive(code({ expiresAt: future }), NOW)).toBe(true);
});

it("counts a code whose uses are spent as not active", () => {
  expect(isDiscountCodeActive(code({ maxUses: 3, usedCount: 3 }), NOW)).toBe(false);
  expect(isDiscountCodeActive(code({ maxUses: 3, usedCount: 2 }), NOW)).toBe(true);
});

it("counts a code that expires exactly now as expired", () => {
  // resolve-coupon refuses `expiresAt <= now`, so the boundary is closed. The two
  // fixtures above are far enough apart that `<` would have passed them too, which
  // is how this drifts: a seller says the code should still work at the minute it
  // stops.
  expect(isDiscountCodeActive(code({ expiresAt: new Date(NOW).toISOString() }), NOW)).toBe(false);
  expect(isDiscountCodeActive(code({ expiresAt: new Date(NOW + 1).toISOString() }), NOW)).toBe(true);
});

it("counts a legacy code with no expiry and no limit as active", () => {
  // Both fields are optional and older codes have neither; a code with no
  // expiresAt never expires, and no maxUses means unlimited.
  expect(isDiscountCodeActive(code(), NOW)).toBe(true);
  expect(isDiscountCodeActive(code({ expiresAt: null, maxUses: null, usedCount: 99 }), NOW)).toBe(true);
});

it("says how many of the shop's codes are live, and how many there are", () => {
  const summary = summarizeDiscountCodes(
    [
      code({ expiresAt: future }),
      code({ expiresAt: past }),
      code({ maxUses: 1, usedCount: 1, discountType: "flat" }),
      code({ discountType: "flat" }),
    ],
    NOW,
  );

  expect(summary.totalCodes).toBe(4);
  // The row's number: two of the four can actually be redeemed.
  expect(summary.activeCodes).toBe(2);
  // The type cards describe what the shop has set up, so they count every code.
  expect(summary.percentageCodes).toBe(2);
  expect(summary.flatCodes).toBe(2);
});

it("does not let a dead code consume one of the eight slots", () => {
  const dead = Array.from({ length: MAX_ACTIVE_DISCOUNT_CODES }, () =>
    code({ expiresAt: past }),
  );

  // The row: eight expired codes used to read as eight active and block Create.
  expect(summarizeDiscountCodes(dead, NOW).activeCodes).toBe(0);
  expect(canCreateDiscountCode(dead, NOW)).toBe(true);

  const live = Array.from({ length: MAX_ACTIVE_DISCOUNT_CODES }, () => code({ expiresAt: future }));
  expect(canCreateDiscountCode(live, NOW)).toBe(false);
  expect(canCreateDiscountCode(live.slice(1), NOW)).toBe(true);

  // A shop holding both: the live ones are what the cap is about.
  expect(canCreateDiscountCode([...dead, ...live.slice(1)], NOW)).toBe(true);
});

// The screen half, read from source: the page has to use these rather than count
// the array itself. The limit of that guard is the same as everywhere - a computed
// count elsewhere would not be seen - but the defect was a `length` in this file.
describe("the page counts with the shared rule", () => {
  const source = () =>
    fs.readFileSync(
      path.join(
        __dirname,
        "../../apps/seller-ui/src/app/(routes)/dashboard/discount-codes/page.tsx",
      ),
      "utf8",
    );

  it("uses the summary and the cap helper", () => {
    const text = source();
    expect(text).toContain("summarizeDiscountCodes");
    expect(text).toContain("canCreateDiscountCode");
    expect(text).toContain("MAX_ACTIVE_DISCOUNT_CODES");
  });

  it("no longer caps on the raw number of codes", () => {
    expect(source()).not.toMatch(/disabled=\{totalCodes\s*>=\s*8\}/);
  });

  it("asks the submit guard the same question as the button (row 925)", () => {
    // The page had a second copy of the cap in its submit handler, counting
    // `discountCodes.length` - so eight codes with three expired opened the form
    // and then refused the save, while the button beside it was enabled.
    expect(source()).toContain("canCreateDiscountCode(discountCodes)");
    expect(source()).toContain("discountCodeCapMessage()");
  });

  it("no longer caps the save on the raw number of codes", () => {
    expect(source()).not.toMatch(/discountCodes\.length\s*>=\s*8/);
    expect(source()).not.toMatch(/You can only create up to 8 discount codes/);
  });

  it("says whether the cap is real", () => {
    // The server counts the same codes with the same rule when a code is saved
    // (row 447), so the page can say the limit is enforced rather than implied.
    expect(source()).toContain("Checked when a code is saved");
  });

  it("no longer calls every code active", () => {
    // The heading and the line both claimed the whole list was active.
    expect(source()).not.toMatch(/Active Discount Codes/);
    expect(source()).not.toMatch(/\{totalCodes\} active codes/);
  });
});
