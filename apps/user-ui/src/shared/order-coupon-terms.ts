// The note beside the discount amount, from the terms the order recorded at the sale.
//
// Row 1357: an order stores the coupon code and the amount that came off, and now the terms as
// they were. Before the snapshot, this note was written from the coupon row - which is the code's
// terms TODAY, so a code edited after the sale made an old order state a percentage it never took.
// The only inputs here are the order's own: the applied amount and the snapshot. Nothing falls
// back to the live coupon row, and nothing is derived from the amount.
export type OrderCouponTerms = {
  discountType?: string | null;
  discountValue?: number | null;
} | null | undefined;

export const couponTermsNote = (applied: number, terms: OrderCouponTerms): string | null => {
  const face = Number(terms?.discountValue ?? 0);
  if (!Number.isFinite(face) || face <= 0) return null;
  // A percentage is a rate, not an amount: it needs its sign or it reads as money.
  if (terms?.discountType === "percentage") return `${face}% off`;
  const faceText = `${face.toFixed(2)} off`;
  // Less came off than the code said, and both numbers are the sale's own: the snapshot's face
  // value and the order's applied amount.
  return applied < face ? `${faceText}, capped at the ${applied.toFixed(2)} of eligible items` : faceText;
};
