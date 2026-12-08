// Row 1053 / issue #1063: the fee is taken on the pre-coupon total and split across a
// session's orders by each order's pre-coupon weight, while an order's own revenue is
// what it charged after its coupon. Nothing clamps a per-order share to that order's
// own total, so an order whose coupon left it a small charge can owe more fee than it
// earned. Every reader dropped the negative instead of carrying it, so the session's
// per-shop earnings added to more than the money that exists and the platform funded
// the gap.
//
// The worked example these fixtures come from, two shops in one session: shop A is
// 1,000.00 EGP before a 990.00 coupon, so its total is 10.00; shop B is 50.00 with no
// coupon. preCouponTotal is 1,050.00 and the buyer pays 60.00, so at a 5% rate the
// session fee is 52.50, under the 60.00 cap, and the cap does not bite. Split by
// pre-coupon weight, A carries 50.00 of it and B carries 2.50. A earned 10.00 and owes
// 50.00: minus 40.00. B earned 47.50, and the two together are the 7.50 that exists.
//
// A zeroed order is the other half of this row and not the shape that makes the
// negative reachable: the fee reader refuses a zero total before an earning can be
// computed, so that order read as an unknown fee rather than a negative one, and the
// repair went hunting for a fee that was recorded. A small positive total needs no
// such guard, which is why it is the case that was missing.
//
// The decided direction is to carry the negative as a debit row rather than clamp it:
// the shop's balance goes negative, the sum holds, and the wallet already prints what
// the shop owes.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findMany: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { orderMoneyOf } from "@packages/utils/order-money";
import { earningEntryFor } from "@packages/utils/seller-ledger";
import { paidDirectlyToSellerMinor } from "../../apps/order-service/src/utils/seller-ledger-write";

// Shop A's order: 10.00 charged after a 990.00 coupon, carrying 50.00 of the session's
// fee, so its share is larger than its own charge.
const smallChargedOrder = (over: Record<string, any> = {}) => ({
  id: "order-a",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  fundsHeldBy: "platform",
  total: 10,
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2026-12-08T09:00:00Z"),
  refundedMinor: 0,
  refundStatus: null,
  discountAmount: 990,
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-12-08T09:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
  createdAt: new Date("2026-12-08T08:00:00Z"),
  ...over,
});

// Shop B's order: 50.00 charged, 2.50 of fee.
const ordinaryOrder = (over: Record<string, any> = {}) =>
  smallChargedOrder({
    id: "order-b",
    total: 50,
    platformFeeMinor: 250,
    discountAmount: 0,
    ...over,
  });

describe("a fee share larger than the order's own charge", () => {
  it("carries it as a debit row instead of dropping it", () => {
    // The case that was missing. At the base this returned null, so the shop kept no
    // row at all and the 40.00 the platform had funded was nowhere in the ledger.
    const money = orderMoneyOf(smallChargedOrder() as any);
    expect(money.sellerEarning).toBe(-40);

    const entry = earningEntryFor(smallChargedOrder() as any);
    expect(entry).not.toBeNull();
    expect(entry!.direction).toBe("debit");
    expect(entry!.amountMinor).toBe(4000);
    expect(entry!.memo).toMatch(/coupon/);
  });

  it("takes it off the figure for a shop the platform paid directly", async () => {
    // A destination charge paid the seller directly, so there is no ledger row to carry
    // the fee and this sum is the wallet's figure. Dropping the negative read 4750 where
    // the two orders together hold 750.
    (prisma as any).orders.findMany.mockResolvedValue([
      smallChargedOrder({ fundsHeldBy: "seller" }),
      ordinaryOrder({ fundsHeldBy: "seller" }),
    ]);

    await expect(paidDirectlyToSellerMinor("shop-1")).resolves.toBe(750);
  });
});

describe("a zeroed order's fee, which is the repair half of the row", () => {
  const zeroCharged = (over: Record<string, any> = {}) =>
    smallChargedOrder({ id: "order-zero", total: 0, platformFeeMinor: 100, discountAmount: 1000, ...over });

  it("reads a recorded fee as known instead of sending the repair after it", () => {
    // Null here said the fee was unknown, and feeUnknownForShop read that as a fee
    // nobody recorded on an order that was charged nothing.
    const money = orderMoneyOf(zeroCharged() as any);
    expect(money.platformFee).toBe(1);
    expect(money.sellerEarning).toBe(-1);
  });

  it("still refuses to guess a fee that was never recorded", () => {
    // The distinction the marker exists for: 0 with no marker is an absent write, not a
    // waived commission.
    const money = orderMoneyOf(zeroCharged({ platformFeeMinor: 0, platformFeeRecordedAt: null }) as any);
    expect(money.platformFee).toBeNull();
    expect(earningEntryFor(zeroCharged({ platformFeeMinor: 0, platformFeeRecordedAt: null }) as any)).toBeNull();
  });
});

describe("an order that earned normally", () => {
  it("keeps a credit, so the debit is not every earning row", () => {
    const entry = earningEntryFor(ordinaryOrder() as any);
    expect(entry!.direction).toBe("credit");
    expect(entry!.amountMinor).toBe(4750);
  });
});
