// The seller's headline is earnings, not revenue, and the rows it could not price are named.
//
// Three figures existed for one order - 400 of reported revenue, 350 in the wallet, 450 of
// earning - and no screen said which was the seller's money, because two were gross of the
// fee and one was not. The card led with revenue, so the largest number on the seller's
// dashboard was money the platform had already kept (row 1820).
//
// Two things this file holds that a label change would not. The fee is null for a cash order
// and for a card order whose fee was never recorded, and a null earning is not zero - so the
// headline counts those rows instead of summing around them. And the loss is clamped per row,
// so the total's deduction can be smaller than the losses recorded, which the payload states
// in two figures rather than leaving to be worked out.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => {
  const state: any = { rows: [] };
  const api = {
    shops: {
      findUnique: async (args: any) =>
        args?.where?.sellerId
          ? { id: "shop-1", isDeleted: false, sellers: { isVerified: true, isBlocked: false, isDeleted: false } }
          : { ratings: 4.5 },
    },
    products: { count: async () => 3 },
    orders: {
      count: async () => state.rows.length,
      findMany: async () => state.rows.map((row: any) => ({ ...row })),
      // The shop scope's raw read: this shop's orders are all keyed as ObjectId, so the anomalous
      // set is empty. What a shop keyed both ways does is pinned in
      // seller-dashboard-both-shop-key-types.spec.ts.
      aggregateRaw: async () => [],
    },
    shopAnalytics: { findUnique: async () => ({ totalVisitors: 10 }) },
  };
  (globalThis as any).__srs = state;
  return { __esModule: true, default: api };
});

import { earningsReadingOf, earningsTotalsOf } from "@packages/utils/order-money";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";

const state = () => (globalThis as any).__srs;

/** A paid card order: 500.00 taken, 50.00 of fee recorded, so the seller earned 450.00. */
const card = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  total: 500,
  paymentMethod: "card",
  platformFeeMinor: 5000,
  platformFeeRecordedAt: new Date("2026-12-01T10:00:00Z"),
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  chargebackLostMinor: null,
  isDeleted: false,
  status: "Paid",
  createdAt: new Date("2026-12-01T10:00:00Z"),
  ...over,
});

beforeEach(() => {
  state().rows = [];
});

describe("one order's contribution", () => {
  it("is the earning, not the revenue", () => {
    const reading = earningsReadingOf(card());
    expect(reading).toEqual({
      kind: "priced",
      earningMinor: 45_000,
      deductedLossMinor: 0,
      excessLossMinor: 0,
    });
  });

  it("takes the recorded loss out of the earning", () => {
    const reading = earningsReadingOf(card({ chargebackLostMinor: 10_000 }));
    expect(reading).toEqual({
      kind: "priced",
      earningMinor: 45_000,
      deductedLossMinor: 10_000,
      excessLossMinor: 0,
    });
  });

  it("clamps a loss larger than the row's earning and reports the excess", () => {
    // No single order prints negative earnings, so the row absorbs what it can and the rest
    // is reported rather than dropped or turned into a debt on that line.
    const reading = earningsReadingOf(card({ chargebackLostMinor: 90_000 }));
    expect(reading).toEqual({
      kind: "priced",
      earningMinor: 45_000,
      deductedLossMinor: 45_000,
      excessLossMinor: 45_000,
    });
  });

  it("absorbs nothing on a row whose earning is already below zero", () => {
    // A fee larger than what the order kept leaves a negative earning - the shape
    // `order-money.ts` already anticipates - and a loss must not be taken out of a row that
    // has nothing to give: it is all excess, not a deeper negative.
    const reading = earningsReadingOf(card({ total: 100, platformFeeMinor: 15_000, chargebackLostMinor: 10_000 }));
    expect(reading).toEqual({
      kind: "priced",
      earningMinor: -5_000,
      deductedLossMinor: 0,
      excessLossMinor: 10_000,
    });
  });

  it("answers a cash order with its whole total as the earning", () => {
    const reading = earningsReadingOf(card({ paymentMethod: "Cash on Delivery", platformFeeMinor: 0, platformFeeRecordedAt: null }));
    expect(reading).toEqual({ kind: "priced", earningMinor: 50_000, deductedLossMinor: 0, excessLossMinor: 0 });
  });

  it("refuses to price a card order whose fee was never recorded", () => {
    // The marker is what tells a waived (0) commission from a fee nobody wrote.
    expect(earningsReadingOf(card({ platformFeeMinor: 0, platformFeeRecordedAt: null }))).toEqual({
      kind: "unpriced",
    });
  });
});

describe("a set of orders", () => {
  it("sums earnings less the losses they absorbed, and counts what it could not price", () => {
    const totals = earningsTotalsOf([
      card(),
      card({ id: "o2", chargebackLostMinor: 10_000 }),
      card({ id: "o3", paymentMethod: "Cash on Delivery", platformFeeMinor: 0, platformFeeRecordedAt: null, total: 200 }),
      card({ id: "o4", platformFeeMinor: 0, platformFeeRecordedAt: null }),
    ]);

    // 450 + (450 - 100) + 200, and the fourth row is counted rather than summed as zero.
    expect(totals.earningsMinor).toBe(100_000);
    expect(totals.deductedLossMinor).toBe(10_000);
    expect(totals.excessLossMinor).toBe(0);
    expect(totals.unpricedCount).toBe(1);
  });
});

describe("the dashboard payload", () => {
  it("leads with earnings and keeps the gross figures as named supporting rows", async () => {
    state().rows = [
      card({ id: "o1" }),
      card({ id: "o2", chargebackLostMinor: 10_000 }),
      card({ id: "o3", paymentMethod: "Cash on Delivery", platformFeeMinor: 0, platformFeeRecordedAt: null, total: 200 }),
      card({ id: "o4", platformFeeMinor: 0, platformFeeRecordedAt: null }),
    ];

    const stats = await fetchShopStats("seller-1");

    // 450 + 350 + 200 = 1,000.00 of earnings, with the fourth order left out and counted.
    expect(stats.earningsTotal).toBe(1_000);
    expect(stats.unpricedCount).toBe(1);
    // Sales is what passed through the shop: 500 + 500 + 200 + 500.
    expect(stats.salesTotal).toBe(1_700);
    // Revenue before fees is the same set net of refunds and recorded losses: 500 + 400 + 200 + 500.
    expect(stats.totalRevenue).toBe(1_600);
    expect(stats.lossesDeductedTotal).toBe(100);
    expect(stats.lossesExceedingEarningTotal).toBe(0);
    // The headline is smaller than the revenue beside it by the fee and the loss, and the two
    // supporting rows are what explain the step.
    expect(stats.earningsTotal).toBeLessThan(stats.totalRevenue);
  });

  it("says how much of a loss no row had anything left to absorb", async () => {
    state().rows = [card({ chargebackLostMinor: 90_000 })];

    const stats = await fetchShopStats("seller-1");

    // 450 of earning, a 900 loss: 450 deducted and 450 that had nothing to come out of.
    expect(stats.earningsTotal).toBe(0);
    expect(stats.lossesDeductedTotal).toBe(450);
    expect(stats.lossesExceedingEarningTotal).toBe(450);
    // Revenue carries the loss the same way, so the two figures agree about the order.
    expect(stats.totalRevenue).toBe(0);
  });

  it("carries the unpriced count as zero when every row could be priced", async () => {
    state().rows = [card()];

    const stats = await fetchShopStats("seller-1");

    expect(stats.unpricedCount).toBe(0);
    expect(stats.earningsTotal).toBe(450);
  });
});
