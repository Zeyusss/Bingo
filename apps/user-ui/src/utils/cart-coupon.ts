// A coupon that was checked once and then left applied.
//
// The cart page verified a code against the cart it had at that moment and kept
// the answer: the discount amount, the percent and the product it applied to.
// Nothing re-checked it when the buyer then changed the cart, so a code for a
// product they had just removed, a code that no longer reaches its minimum, or
// a percentage whose amount had moved stayed "applied" - and the total at the
// bottom of the page kept subtracting a discount the checkout would not give.
//
// This re-checks the stored code whenever the cart changes, and clears it with
// a sentence the buyer can read when it no longer applies.

import { lineKeyOf } from "apps/user-ui/src/utils/variant-key";
import { cartAmount } from "apps/user-ui/src/utils/cart-price";

/** The coupon as the cart page keeps it: the code plus what it takes off. */
export interface AppliedCoupon {
  code: string;
  discountAmount: number;
  discountPercent: number;
  discountProductId: string;
}

/** What a re-check leaves behind, and what the buyer should be told. */
export interface CouponCheck {
  coupon: AppliedCoupon | null;
  /** "" when there is nothing to say. A sentence otherwise. */
  message: string;
  /** The cart this answer belongs to. */
  signature: string;
  /**
   * True when the check got no answer at all - a rate limit or a network
   * failure - as opposed to an answer saying the coupon does not apply. The
   * caller keeps the coupon on this and tries again: a buyer editing their cart
   * must not lose a discount they are entitled to because a limiter counted
   * the edits.
   */
  retry: boolean;
}

const lineQuantity = (item: any): number => {
  const raw = typeof item?.quantity === "string" ? parseFloat(item.quantity) : item?.quantity;
  const quantity = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 1;
  return quantity > 0 ? quantity : 0;
};

/**
 * The cart's shape: which lines it holds and how many of each. A coupon depends
 * on exactly this, so the same signature means the same discount.
 */
export function cartSignature(items: any[] | null | undefined): string {
  if (!Array.isArray(items) || items.length === 0) return "";
  return items
    .map((item) => `${item?.id ?? ""}|${lineKeyOf(item)}:${lineQuantity(item)}`)
    .sort()
    .join(";");
}

/** Told to the buyer when a coupon stops applying. */
export function couponRemovedMessage(code: string, reason?: unknown): string {
  const said = typeof reason === "string" ? reason.trim() : "";
  if (said) return `Coupon "${code}" was removed: ${said}`;
  return `Coupon "${code}" no longer applies to your cart, so it was removed.`;
}

/**
 * The sentences the checkout answers a refused coupon with.
 *
 * The response carries a status and a sentence and nothing machine-readable, so
 * the client recognises a coupon refusal by the sentence the server itself
 * throws - resolveCouponFromDb and the coupon claim in payment.ts. A rewording
 * on the server side would silently stop this matching, which is why the list
 * lives in one place and why the durable fix is a reason code in the response
 * rather than a longer list here.
 */
const COUPON_REFUSALS = [
  "You have already used this coupon.",
  "This coupon has been fully used.",
  "Sign in to use this coupon.",
  "This coupon has expired.",
  "Coupon code isn't valid!",
  "No eligible product in cart for this coupon, or coupon does not belong to this shop.",
  "Invalid coupon type.",
  "A checkout with this coupon is still in progress. If that checkout is cancelled or expires, the use comes back; if it completes, the coupon is used there.",
];

/** Whether a checkout's refusal was about the coupon. */
export function isCouponRefusal(status: unknown, message: unknown): boolean {
  const code = typeof status === "number" ? status : Number(status);
  // 409 is the claim refusal; 400 is the coupon resolver's own validation.
  if (code !== 409 && code !== 400) return false;
  const said = typeof message === "string" ? message.trim() : "";
  if (!said) return false;
  return COUPON_REFUSALS.includes(said);
}

/**
 * What the summary shows after the checkout refuses.
 *
 * A refusal about the coupon is a verdict on it for this attempt: the summary
 * may not keep subtracting a discount that checkout will not give, and the buyer
 * gets one sentence rather than a discount beside a refusal. Any other refusal
 * returns null and leaves the coupon exactly where it is - a stock collision is
 * not a verdict on a code that is still valid.
 */
export function couponAfterCheckoutRefusal(
  coupon: CouponOnScreen,
  status: unknown,
  message: unknown
): { coupon: CouponOnScreen; message: string } | null {
  if (!coupon.code) return null;
  if (!isCouponRefusal(status, message)) return null;
  return {
    coupon: { code: "", discountAmount: 0, discountPercent: 0, discountProductId: "" },
    message: couponRemovedMessage(coupon.code, message),
  };
}

/** Told to the buyer when the re-check kept failing. The coupon stays applied. */
export function couponUncheckedMessage(code: string): string {
  return `We could not re-check coupon "${code}" after your cart changed. It is still applied, and checkout will confirm it.`;
}

/** The coupon as the page holds it while the buyer is looking at it. */
export interface CouponOnScreen {
  code: string;
  discountAmount: number;
  discountPercent: number;
  discountProductId: string;
}

/** What the page should do with a check's answer. */
export interface CouponTransition {
  /** What to show. Unchanged from the screen when `retry` is true. */
  coupon: CouponOnScreen;
  /** True when the page should keep the coupon and try again, saying nothing. */
  retry: boolean;
  /** A sentence for the buyer, "" for none. */
  message: string;
  /** The cart to record as checked, or null when nothing should change. */
  signature: string | null;
}

/**
 * The page's rule for a check's answer, in one place so it can be tested.
 *
 * A check that got no answer - a 429 from the verify-coupon limiter, a dropped
 * request - is not a verdict on the coupon: the buyer keeps the discount that
 * is on screen and the check comes back later. Only an answer saying the coupon
 * does not apply takes it away.
 */
export function couponTransition(
  onScreen: CouponOnScreen,
  check: CouponCheck
): CouponTransition {
  if (check.retry) {
    return { coupon: onScreen, retry: true, message: "", signature: null };
  }
  return {
    coupon: check.coupon ?? {
      code: "",
      discountAmount: 0,
      discountPercent: 0,
      discountProductId: "",
    },
    retry: false,
    message: check.message,
    signature: check.signature,
  };
}

/**
 * Re-checks a coupon and lets the answer through only when it still describes
 * the cart on screen.
 *
 * The sequence this exists for: a check starts for cart B, the buyer puts the
 * cart back to A before it answers, and B's answer arrives for a cart that is no
 * longer there. A newer-check-wins token alone does not catch it - going back to
 * A starts no new check, because A is the cart the coupon was already checked
 * against - so the answer would clear a coupon that applies perfectly well to
 * what the buyer is looking at. The answer carries the signature it was computed
 * for, and an answer for any other cart changes nothing.
 */
export async function reverifyCouponForCart(args: {
  code: string;
  cart: any[] | null | undefined;
  verify: (code: string, cart: any[]) => Promise<any>;
  /** The signature of the cart on screen now, read when the answer lands. */
  currentSignature: () => string;
  /** False when a newer check has started since this one. */
  isLatest: () => boolean;
}): Promise<CouponCheck | null> {
  const check = await reverifyCoupon(args.code, args.cart, args.verify);
  if (!args.isLatest()) return null;
  if (check.signature !== args.currentSignature()) return null;
  return check;
}

/**
 * Re-checks a stored coupon against the cart as it is now.
 *
 * `verify` is the verify-coupon call, so this can be tested without a server.
 * When the check cannot run, the coupon is cleared rather than kept: the page
 * must not show a discount the checkout may refuse, and applying a code again
 * is one click. The caller decides what to do with the answer.
 */
export async function reverifyCoupon(
  code: string,
  cart: any[] | null | undefined,
  verify: (code: string, cart: any[]) => Promise<any>
): Promise<CouponCheck> {
  const trimmed = typeof code === "string" ? code.trim() : "";
  const signature = cartSignature(cart);
  if (!trimmed) return { coupon: null, message: "", signature, retry: false };
  if (!Array.isArray(cart) || cart.length === 0) {
    return { coupon: null, message: couponRemovedMessage(trimmed), signature, retry: false };
  }

  let data: any;
  try {
    data = await verify(trimmed, cart);
  } catch {
    // No answer: a rate limit (429) or a network failure. Not a verdict on the
    // coupon, so the caller keeps it and tries again.
    return { coupon: null, message: "", signature, retry: true };
  }

  if (!data || !data.valid) {
    return {
      coupon: null,
      message: couponRemovedMessage(trimmed, data?.message),
      signature,
      retry: false,
    };
  }

  return {
    coupon: {
      code: trimmed,
      discountAmount: cartAmount(data.discountAmount),
      discountPercent: cartAmount(data.discount),
      discountProductId:
        typeof data.discountedProductId === "string" ? data.discountedProductId : "",
    },
    message: "",
    signature,
    retry: false,
  };
}
