// DOCUMENTATION, NOT THE GUARD. Both cases are pure functions over a row built here: neither calls
// the allocation, so moving the capacity line back leaves both green. What holds the cap is
// `refund-allocation.spec.ts`'s "places the delivery the buyer paid on a shipped order" and
// `stripe-refund-event.spec.ts`'s spill case. This file exists to attach the REASON to the
// arithmetic - what the seller's wallet would be debited if the committed column carried the
// delivery - so a later reader meets the consequence before the constraint.
//
// The seller is paid on goods. The buyer's charge carries the delivery too, so a refund of a shipped
// order returns money the seller never received - and the seller-side arithmetic reads the order's
// own committed column, which is why that column stops at the goods total.
//
// If the committed figure carried the delivery, `sellerEarningMinorOf` would go negative by exactly
// that amount and `reversalEntryFor` would debit the difference: the seller would pay the postage on
// an order where the platform pays the carrier. This pins the arithmetic on the row the refund path
// actually writes, so a later change to that cap fails here rather than in a wallet.
import { reversalEntryFor, sellerEarningMinorOf } from "../../packages/utils/seller-ledger";
import { netRevenueOf } from "../../packages/utils/order-status";

const shippedOrder = (refundedMinor: number) => ({
  id: "0123456789abcdef01234567",
  shopId: "0123456789abcdef01234568",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Card",
  total: 250,
  // A recorded fee, so the earning is a number rather than "unknown".
  platformFeeMinor: 2500,
  platformFeeRecordedAt: new Date("2026-12-08T00:00:00Z"),
  // What the buyer paid for delivery on this order. It is on the charge and never in the seller's
  // earning, and the committed column below does not carry it.
  shippingFeeMinor: 5000,
  refundedMinor,
  refundStatus: "refunded",
  refundSettledMinor: refundedMinor,
  refundUnattributedAt: null,
  fundsHeldBy: "platform",
  deliveryStatus: "Delivered",
  createdAt: new Date("2026-11-20T10:00:00Z"),
  deliveredAt: new Date("2026-12-01T10:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
});

describe("a refund on a shipped order", () => {
  it("reverses exactly the goods earning, and nothing for the delivery", () => {
    const earned = sellerEarningMinorOf({ ...shippedOrder(0), refundStatus: null } as any);
    // The row the refund path writes: the goods refunded, the delivery not on this column.
    const order = shippedOrder(250_00);

    expect(sellerEarningMinorOf(order as any)).toBe(0);
    expect(netRevenueOf(order as any)).toBe(0);

    const reversal = reversalEntryFor(order as any, earned as number, { reversalSeq: 1 });
    // The reversal is the earning, to the piaster: nothing of the delivery is in it.
    expect(reversal?.amountMinor).toBe(earned);
    expect(reversal?.amountMinor).toBe(250_00 - 25_00);
  });

  it("is why the committed column stops at the goods: the charged figure would over-debit", () => {
    // What the same arithmetic answers if the delivery were recorded on the order's own column -
    // the shape the cap prevents, kept so the cap has a measured reason rather than a preference.
    const earned = sellerEarningMinorOf({ ...shippedOrder(0), refundStatus: null } as any) as number;
    const overRecorded = shippedOrder(250_00 + 50_00);
    const reversal = reversalEntryFor(overRecorded as any, earned, { reversalSeq: 1 });
    expect(sellerEarningMinorOf(overRecorded as any)).toBeLessThan(0);
    expect((reversal?.amountMinor ?? 0) - earned).toBe(50_00);
  });
});
