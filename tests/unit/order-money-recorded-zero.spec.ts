// A fee of zero that was recorded, against a fee nobody recorded.
//
// `orders.platformFeeMinor` is non-nullable and defaults to 0, so a waived
// commission and a write that failed both read 0. The marker written with the fee
// is what separates them, and these cases pin the separation at each place a
// reader asks the question, because the answer decides whether a shop is paid.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn() },
    ledger_entries: { findFirst: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { orderMoneyOf } from "@packages/utils/order-money";
import { feeUnknownForShop } from "../../apps/order-service/src/utils/seller-ledger-write";

const db = prisma as any;

const recorded = new Date("2026-12-08T00:00:00Z");

const order = (extra: Record<string, unknown> = {}) => ({
  total: 200,
  paymentMethod: "card",
  platformFeeMinor: 0,
  platformFeeRecordedAt: recorded,
  ...extra,
});

describe("a fee of zero", () => {
  it("is a fee of nothing when the marker is there, and the shop keeps the order", () => {
    const money = orderMoneyOf(order());

    expect(money.platformFee).toBe(0);
    expect(money.feeRecorded).toBe(true);
    expect(money.sellerEarning).toBe(200);
  });

  it("is an unknown fee when the same zero has no marker", () => {
    const money = orderMoneyOf(order({ platformFeeRecordedAt: null }));

    expect(money.platformFee).toBeNull();
    expect(money.feeRecorded).toBe(false);
    expect(money.sellerEarning).toBeNull();
  });

  it("stays a recorded zero through a partial refund, not an unknown one", () => {
    // 200 EGP order, 80 EGP back: the fee's share of what was kept is a share of
    // nothing, and it is a known nothing rather than a missing number.
    const money = orderMoneyOf(
      order({ refundedMinor: 8000, refundStatus: "refunded" }),
    );

    expect(money.netRevenue).toBe(120);
    expect(money.platformFee).toBe(0);
    expect(money.feeRecorded).toBe(true);
    expect(money.sellerEarning).toBe(120);
  });

  it("is not what the unknown-fee report selects, so a waived order is not listed", async () => {
    // The report is the reader that decides whether somebody is sent to repair a fee, so
    // this asks it rather than re-asking orderMoneyOf: feeUnknownForShop keeps an order
    // unless `feeRecorded === false`, and a report that read the fee for truthiness would
    // list every waived commission as a gap.
    db.ledger_entries.findFirst.mockResolvedValue({ createdAt: recorded });
    db.orders.findMany.mockResolvedValue([{ ...order(), id: "o-waived" }]);

    expect(await feeUnknownForShop("shop-1")).toEqual({ count: 0, orderIds: [] });

    // The control, so the case cannot pass by the report returning nothing for everything:
    // the same order with no marker is exactly what the report exists to find.
    db.orders.findMany.mockResolvedValue([
      { ...order({ platformFeeRecordedAt: null }), id: "o-unrecorded" },
    ]);

    expect(await feeUnknownForShop("shop-1")).toEqual({
      count: 1,
      orderIds: ["o-unrecorded"],
    });
  });
});
