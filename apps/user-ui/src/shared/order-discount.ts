// What a coupon took off, and why that is not the same as its face value.
//
// A coupon is capped at the eligible lines it applies to
// (apps/order-service/src/utils/resolve-coupon.ts), so a 20 EGP flat code on a
// single 10.00 eligible item takes 10.00 off by design. The order page used to
// print both numbers in one line - "-10.00 EGP(20 EGP off )" - with nothing
// saying which was which, and it printed a percentage as a bare number, so a 20%
// coupon read as EGP 20 on the page that records the payment (row 511).
//
// The applied amount is the figure the page already prints with the currency;
// this returns only the note that goes beside it, so the money is written once.
export type OrderCoupon = {
  discountType?: string | null;
  discountValue?: number | null;
} | null | undefined;

export const discountReason = (applied: number, coupon: OrderCoupon): string | null => {
  const face = Number(coupon?.discountValue ?? 0);
  if (!Number.isFinite(face) || face <= 0) return null;
  // A percentage is a rate, not an amount: it needs its sign or it reads as money.
  if (coupon?.discountType === "percentage") return `${face}% off`;
  const faceText = `${face.toFixed(2)} off`;
  // Less came off than the code says: the eligible lines were the limit, and the
  // applied amount is what they came to.
  return applied < face ? `${faceText}, capped at the ${applied.toFixed(2)} of eligible items` : faceText;
};
