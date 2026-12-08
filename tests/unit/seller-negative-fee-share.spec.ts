// Row 1053 / issue #1063: a coupon that takes one shop's order to zero leaves that
// order holding a share of the fee taken on the pre-coupon total, and every reader
// dropped the negative instead of carrying it - so the session's per-shop earnings
// added to more than the money that exists and the platform funded the gap.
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

const zeroChargedOrder = (over: Record<string, any> = {}) => ({
  id: "order-zero",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  fundsHeldBy: "platform",
  total: 0,
  // The share of a fee taken on the pre-coupon total: 100 piastres on an order the
  // coupon took to nothing.
  platformFeeMinor: 100,
  platformFeeRecordedAt: new Date("2026-12-08T09:00:00Z"),
  refundedMinor: 0,
  refundStatus: null,
  discountAmount: 10,
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-12-08T09:00:00Z"),
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
  createdAt: new Date("2026-12-08T08:00:00Z"),
  ...over,
});

describe("a coupon-zeroed order's fee share", () => {
  it("reads the recorded fee as known, and the earning as negative", () => {
    // Null here said the fee was unknown, which sent the fee repair after an order
    // that needs none and hid the shop's negative share from the wallet.
    const money = orderMoneyOf(zeroChargedOrder() as any);
    expect(money.platformFee).toBe(1);
    expect(money.sellerEarning).toBe(-1);
  });

  it("carries the share as a debit row instead of dropping it", () => {
    const entry = earningEntryFor(zeroChargedOrder() as any);
    expect(entry).not.toBeNull();
    expect(entry!.direction).toBe("debit");
    expect(entry!.amountMinor).toBe(100);
    expect(entry!.memo).toMatch(/coupon/);
  });

  it("still refuses to guess a fee that was never recorded", () => {
    // The distinction the marker exists for: 0 with no marker is an absent write,
    // not a waived commission.
    const money = orderMoneyOf(zeroChargedOrder({ platformFeeMinor: 0, platformFeeRecordedAt: null }) as any);
    expect(money.platformFee).toBeNull();
    expect(earningEntryFor(zeroChargedOrder({ platformFeeMinor: 0, platformFeeRecordedAt: null }) as any)).toBeNull();
  });

  it("keeps an ordinary credit for an order that earned", () => {
    const entry = earningEntryFor(
      zeroChargedOrder({ total: 100, platformFeeMinor: 2000, discountAmount: 0 }) as any,
    );
    expect(entry!.direction).toBe("credit");
    expect(entry!.amountMinor).toBe(8000);
  });
});

describe("a shop paid directly for a coupon-zeroed order", () => {
  it("takes the negative share off the figure instead of adding nothing", async () => {
    // A destination charge paid the seller directly, so there is no ledger row to
    // carry the fee: the wallet's figure is this sum. Dropping the negative made it
    // read higher than the money that exists.
    (prisma as any).orders.findMany.mockResolvedValue([
      zeroChargedOrder({ fundsHeldBy: "seller" }),
      zeroChargedOrder({ id: "order-earned", total: 100, platformFeeMinor: 2000, fundsHeldBy: "seller" }),
    ]);

    await expect(paidDirectlyToSellerMinor("shop-1")).resolves.toBe(7900);
  });
});
