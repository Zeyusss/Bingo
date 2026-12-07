import { unset } from "@packages/libs/mongo/unset";

// What a discount code's state is, in the same terms the checkout refuses it.
//
// The seller's page counted every code it was handed as "active" and capped new
// codes against that count (row 426): eight expired codes read as "8 active codes",
// blocked the Create button, and none of them could be redeemed. The list itself was
// honest - each row says "Expired" or "N of M used" - but the number above it and the
// cap below it were not.
//
// The rules are the ones order-service's resolve-coupon applies at checkout: an
// `expiresAt` in the past is refused, and so is a code whose `maxUses` have all been
// used. A code with no `expiresAt` never expires and one with no `maxUses` is
// unlimited; both are how legacy codes were written, and neither is inactive.
//
// This mirrors that rule rather than importing it, because the checkout's version
// reads Prisma rows inside a transaction and this one reads what the list endpoint
// serialised. A follow-up that puts both on this function is worth doing; until
// then the spec pins the shapes that matter and names the duplication.
//
// What this count is, exactly: the codes a buyer could start a checkout with, not
// the codes one could certainly finish with. The claim path counts the uses a
// checkout is already holding - `usedCount + live claims >= maxUses` refuses
// (coupon-claim.ts) - so a code one use short of its limit can read active here
// while another buyer's in-flight checkout already holds that last use. Counting
// those would need the claim table, which the list endpoint does not receive, and a
// number that guessed at it would be worse than one that is exactly what it says.
// The label is "active", and this is the honest extent of it.
export const MAX_ACTIVE_DISCOUNT_CODES = 8;

/**
 * The codes a seller could still redeem, as a where clause for the cap's read.
 *
 * The first version of the cap filtered `{ expiresAt: null }` for codes with no
 * expiry, and on Mongo that matches only a field written as an explicit null:
 * `discount_codes.create` omits `expiresAt` entirely when the seller sets none, so
 * the field is absent, and the filter skipped exactly the codes that never expire.
 * A seller with eight non-expiring codes counted zero and could create eight more,
 * which is the cap being bypassed by the codes it exists to count.
 *
 * `unset()` is the repo's treatment for that: a null arm paired with an absent arm,
 * so both forms of "no value" are read. The expiry arm sits in the same OR because
 * a code with a future expiry is live too; the past ones are the only rows this
 * read is allowed to drop.
 */
export const liveDiscountCodesWhere = (sellerId: string, now: Date = new Date()) => ({
  sellerId,
  OR: [...unset("expiresAt").OR, { expiresAt: { gt: now } }],
});

export interface DiscountCodeLiveness {
  discountType?: string | null;
  expiresAt?: string | Date | null;
  maxUses?: number | null;
  usedCount?: number | null;
}

const timeOf = (value: string | Date): number => {
  const at = value instanceof Date ? value : new Date(value);
  const time = at.getTime();
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
};

/** Whether a buyer could redeem this code now. */
export const isDiscountCodeActive = (
  code: DiscountCodeLiveness,
  now: number = Date.now(),
): boolean => {
  if (code.expiresAt) {
    if (timeOf(code.expiresAt) <= now) return false;
  }
  if (code.maxUses != null && (code.usedCount ?? 0) >= code.maxUses) return false;
  return true;
};

export interface DiscountCodeSummary {
  totalCodes: number;
  activeCodes: number;
  percentageCodes: number;
  flatCodes: number;
}

/**
 * The numbers the page shows. `percentageCodes` and `flatCodes` count every code,
 * because they describe what the shop has set up; `activeCodes` counts only the ones
 * a buyer could use, because that is what its label says and what the cap is for.
 */
export const summarizeDiscountCodes = (
  codes: DiscountCodeLiveness[],
  now: number = Date.now(),
): DiscountCodeSummary => ({
  totalCodes: codes.length,
  activeCodes: codes.filter((code) => isDiscountCodeActive(code, now)).length,
  percentageCodes: codes.filter((code) => code.discountType === "percentage").length,
  flatCodes: codes.filter((code) => code.discountType === "flat").length,
});

/** Whether the seller may add another code: the cap counts the live ones. */
export const canCreateDiscountCode = (
  codes: DiscountCodeLiveness[],
  now: number = Date.now(),
): boolean => summarizeDiscountCodes(codes, now).activeCodes < MAX_ACTIVE_DISCOUNT_CODES;
