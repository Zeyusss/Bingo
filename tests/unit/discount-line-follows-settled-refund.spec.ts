// Row 1161: the wallet's coupon line prorated the seller's discount on `refundedMinor`, the
// commitment column, which `refundRecord` writes at the FULL total the moment a refund is
// committed or reserved. So a queued, manual or reserved refund cut the coupon line before
// any money moved, and a full reservation dropped it to zero while the order still counted
// at full value on the revenue line beside it - the seller shown carrying less coupon cost
// than they carry, on the line the wallet exists to show.
//
// The kept fraction now comes from `netRevenueOf`, the function the revenue line is built
// from, so the two lines cannot disagree about the same order.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn() },
    orders: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { discountMinorForShop } from "../../apps/order-service/src/utils/seller-ledger-write";

const db = prisma as any;

const order = (over: Record<string, any> = {}) => ({
  discountAmount: 20, // 20.00 off
  total: 100, // a 100.00 order
  refundedMinor: null,
  refundStatus: null,
  refundSettledMinor: null,
  refundUnattributedAt: null,
  ...over,
});

const cost = async (row: Record<string, any>) => {
  db.ledger_entries.findMany.mockResolvedValue([{ orderId: "order-1" }]);
  db.orders.findMany.mockResolvedValue([row]);
  return discountMinorForShop("shop-1");
};

beforeEach(() => jest.clearAllMocks());

describe("the coupon line follows what moved, not what was promised", () => {
  it("keeps the full cost on an order with no refund", async () => {
    expect(await cost(order())).toBe(2000);
  });

  it("keeps the full cost when a refund is committed but nothing has moved", async () => {
    // The commitment column carries the whole order the moment a refund is committed or
    // reserved. Nothing has left, so the seller still carries the coupon.
    expect(
      await cost(order({ refundedMinor: 10000, refundStatus: "manual_pending", refundSettledMinor: null })),
    ).toBe(2000);
    expect(await cost(order({ refundedMinor: 10000, refundStatus: "pending" }))).toBe(2000);
  });

  it("cuts the cost in proportion when part of the money actually went back", async () => {
    // Half the order settled back: the seller kept half, so they carry half the coupon.
    expect(await cost(order({ refundedMinor: 10000, refundSettledMinor: 5000 }))).toBe(1000);
  });

  it("drops the cost to nothing once the order is fully refunded", async () => {
    expect(
      await cost(order({ refundedMinor: 10000, refundStatus: "refunded", refundSettledMinor: 10000 })),
    ).toBe(0);
  });

  it("counts nothing on an order whose refund cannot be attributed", async () => {
    // `netRevenueOf` counts an unattributed order at nothing, so the coupon line follows it
    // to nothing. The wallet reports the unattributed money on its own line
    // (`unattributedMinorForShop`), so the coupon line stepping away hides nothing, and zero
    // is the generous direction on a cost line: the seller is charged nothing for a coupon on
    // that order and the platform carries it.
    expect(
      await cost(order({ refundUnattributedAt: new Date("2026-12-01T10:00:00.000Z"), refundedMinor: null })),
    ).toBe(0);
  });

  it("agrees with the revenue line on every one of those shapes", async () => {
    // The point of reading the same function: kept cost and kept revenue are one story.
    const shapes = [
      order(),
      order({ refundedMinor: 10000, refundStatus: "manual_pending" }),
      order({ refundedMinor: 10000, refundSettledMinor: 5000 }),
      order({ refundedMinor: 10000, refundStatus: "refunded", refundSettledMinor: 10000 }),
      order({ refundUnattributedAt: new Date("2026-12-01T10:00:00.000Z"), refundedMinor: null }),
    ];
    for (const shape of shapes) {
      const keptCost = await cost(shape);
      const { netRevenueOf } = require("@packages/utils/order-status");
      const keptRevenue = Math.round(netRevenueOf(shape) * 100);
      // The coupon is 20% of the order, so the cost the seller carries is 20% of what they
      // kept. Equality here is what a second opinion about the same order cannot produce.
      expect(keptCost).toBe(Math.round(2000 * (keptRevenue / 10000)));
    }
  });
});
