// Row 443: two readers answer "can this coupon be used now", and this spec pins that they
// agree. They are packages/utils/discount-code isDiscountCodeActive (what the seller's list
// and its cap read) and order-service resolve-coupon (what the cart, the payment step and
// the checkout read). They share no code: resolve-coupon decides from its own reads.
//
// The sentence this file asserts: with no claims held, resolveCouponFromDb refuses a code
// exactly when isDiscountCodeActive says it is not active. Every row of the table is one
// code shape; there is no row the sentence does not cover.
//
// The one intended gap is the last case and is pinned as intended, not as a defect. The
// resolver also counts the uses other checkouts are holding (usedCount + held >= maxUses,
// coupon-claim.ts) and the list endpoint has no claim table, so a code one use short of
// its limit reads active in the list while the resolver already refuses it. That is stated
// in discount-code.ts's own header. Collapsing the two onto one function would drop the held
// count and the expiry sweep from the checkout, which is a money-path change and not this
// row's business.
//
// This is a guard on agreement, not coverage of a flow: it reds if either side's expiry
// or cap rule moves without the other.
const findUnique = jest.fn();
const findMany = jest.fn();
const countRedemptions = jest.fn();
const countClaims = jest.fn();
const findClaims = jest.fn();
const deleteClaims = jest.fn();
const updateUsage = jest.fn();
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    discount_codes: { findUnique },
    shops: { findMany },
    coupon_redemptions: { count: countRedemptions },
    coupon_claims: { count: countClaims, findMany: findClaims, deleteMany: deleteClaims },
    coupon_user_usage: { updateMany: updateUsage },
  };
  client.$transaction = jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client };
});

import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";
import { isDiscountCodeActive } from "@packages/utils/discount-code";

const NOW = new Date("2026-12-06T18:00:00.000Z").getTime();

const line = {
  id: "p1", title: "Mug", shopId: "shop1", quantity: 2, sale_price: 50, regular_price: 50,
  discount_codes: ["d1"], selectedOptions: {}, personalizationData: null,
} as any;

const stored = (over: Record<string, unknown> = {}) => ({
  id: "d1", discountCode: "SAVE10", discountType: "percentage", discountValue: 10,
  sellerId: "s1", expiresAt: null, maxUses: null, usedCount: 0, perUserLimit: null, ...over,
});

const refuses = async (row: ReturnType<typeof stored>): Promise<boolean> => {
  findUnique.mockResolvedValue(row);
  try {
    await resolveCouponFromDb("SAVE10", [line], "u1");
    return false;
  } catch (error: any) {
    // Only the two liveness refusals count. Any other failure is a broken harness, not
    // an answer, and must not read as "refused".
    if (/expired|fully used/.test(String(error?.message))) return true;
    throw error;
  }
};

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
  findUnique.mockReset();
  findMany.mockReset().mockResolvedValue([{ id: "shop1", sellerId: "s1" }]);
  countRedemptions.mockReset().mockResolvedValue(0);
  countClaims.mockReset().mockResolvedValue(0);
  findClaims.mockReset().mockResolvedValue([]);
  deleteClaims.mockReset().mockResolvedValue({ count: 0 });
  updateUsage.mockReset().mockResolvedValue({ count: 1 });
});

afterEach(() => jest.restoreAllMocks());

const iso = (ms: number) => new Date(ms);

const shapes: Array<[string, Record<string, unknown>]> = [
  ["no limits at all", {}],
  ["expiry in the future", { expiresAt: iso(NOW + 86_400_000) }],
  ["expiry one millisecond ahead", { expiresAt: iso(NOW + 1) }],
  ["expiry exactly now", { expiresAt: iso(NOW) }],
  ["expiry in the past", { expiresAt: iso(NOW - 86_400_000) }],
  ["uses below the limit", { maxUses: 3, usedCount: 2 }],
  ["uses at the limit", { maxUses: 3, usedCount: 3 }],
  ["uses above the limit", { maxUses: 3, usedCount: 7 }],
  ["a limit of zero", { maxUses: 0, usedCount: 0 }],
  ["no limit and a high use count", { maxUses: null, usedCount: 99 }],
  ["future expiry and uses at the limit", { expiresAt: iso(NOW + 86_400_000), maxUses: 2, usedCount: 2 }],
  ["past expiry and uses below the limit", { expiresAt: iso(NOW - 1), maxUses: 2, usedCount: 1 }],
];

describe("coupon liveness: the list's rule and the resolver agree", () => {
  it.each(shapes)("%s", async (_name, over) => {
    const row = stored(over);
    const active = isDiscountCodeActive(
      { expiresAt: row.expiresAt as Date | null, maxUses: row.maxUses as number | null, usedCount: row.usedCount as number },
      NOW,
    );

    expect(await refuses(row)).toBe(!active);
  });

  it("is a real comparison: the table holds both answers", async () => {
    const answers = new Set<boolean>();
    for (const [, over] of shapes) {
      const row = stored(over);
      answers.add(
        isDiscountCodeActive(
          { expiresAt: row.expiresAt as Date | null, maxUses: row.maxUses as number | null, usedCount: row.usedCount as number },
          NOW,
        ),
      );
    }
    expect(answers).toEqual(new Set([true, false]));
  });

  it("the intended gap: a held claim makes the resolver refuse a code the list still reads as active", async () => {
    // One use short of the limit by the stored count, and another checkout holds that
    // last use. The list cannot see the claim table, so it says active. The resolver
    // counts the claim and refuses. This is deliberate, not a drift.
    const row = stored({ maxUses: 3, usedCount: 2 });
    countClaims.mockResolvedValue(1);

    expect(isDiscountCodeActive({ expiresAt: null, maxUses: 3, usedCount: 2 }, NOW)).toBe(true);
    expect(await refuses(row)).toBe(true);
  });
});
