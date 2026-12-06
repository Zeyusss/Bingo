// A refunded order keeps `Paid`, so every sum over Paid carried money that had
// already been given back. These are the money figures that change: each one is
// net of refunds, and the counts beside them are not.
//
// The four figures that must NOT move are asserted here too, because the cheap
// way to make this row pass is to make every reader of saleOrderWhere net, which
// would quietly change what an order count means.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: {
      findMany: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
    },
    order_items: { findMany: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    products: { count: jest.fn(), findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { netRevenueOf, countsAsSale, netSaleOrderWhere } from "@packages/utils/order-status";
import { fetchShopRevenueData, fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";
import { fetchRevenueData } from "../../apps/admin-service/src/utils/dashboardData";

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
});

describe("netRevenueOf", () => {
  it("keeps an untouched sale at its total", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: null, refundStatus: null })).toBe(300);
  });

  it("subtracts a partial refund, which the status alone would miss", () => {
    // refundStatus "pending" is not "refunded", so a filter on the status counts
    // this order at full value while 75 of its 300 has gone back.
    expect(netRevenueOf({ total: 300, refundedMinor: 7500, refundStatus: "pending" })).toBe(225);
  });

  it("nets a full refund recorded before the amount column existed to zero", () => {
    // Rows written before refundedMinor carry the status and not the amount; the
    // status is the only record that the money went back.
    expect(netRevenueOf({ total: 300, refundedMinor: null, refundStatus: "refunded" })).toBe(0);
  });

  it("keeps full value when a refund was recorded but nothing is confirmed back", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: null, refundStatus: "manual_pending" })).toBe(300);
  });

  it("does not subtract the whole total the writer reserves on a committed refund", () => {
    // refundRecord(false, 300) writes the whole order total into refundedMinor
    // with the status "pending": that is the reservation a later case decision is
    // capped against, not money that has gone back. Before this case, the chart
    // showed this order at 0 while the buyer still had their money.
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "pending" })).toBe(300);
  });

  it("treats a reserved total under the manual statuses the same way", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "manual" })).toBe(300);
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "manual_pending" })).toBe(300);
  });

  it("subtracts a refund above the total, and clamps at zero", () => {
    // Above the total is real money out - the writer only goes past the total on
    // the moneyMoved path, where the provider has already paid - so it is not a
    // reservation. The answer cannot go negative.
    expect(netRevenueOf({ total: 300, refundedMinor: 30001, refundStatus: "pending" })).toBe(0);
  });

  it("subtracts the same total once the refund is confirmed", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "refunded" })).toBe(0);
  });

  it("counts nothing for a refund the row cannot attribute, rather than the full total", () => {
    // refundUnattributedAt says the money moved but this order cannot say how
    // much: full value is the overstating direction.
    expect(
      netRevenueOf({
        total: 300,
        refundedMinor: null,
        refundStatus: null,
        refundUnattributedAt: new Date("2026-12-01T00:00:00Z"),
      }),
    ).toBe(0);
  });
});

describe("countsAsSale", () => {
  it("matches the shared predicate, including a soft-deleted row", () => {
    expect(countsAsSale({ status: "Paid", isDeleted: false })).toBe(true);
    expect(countsAsSale({ status: "Paid", isDeleted: true })).toBe(false);
    expect(countsAsSale({ status: "Pending" })).toBe(false);
  });

  it("drops a row with no isDeleted, the way the query does", () => {
    // A row written before the column existed. A required Boolean has no filter
    // that matches an absent field on this Prisma/Mongo client, so the row is
    // invisible to every read that uses the clause; the in-memory answer has to
    // agree, or a count and a money figure built from the same rows disagree
    // about the same order. The remedy for the row is the backfill, not a second
    // definition of "not deleted".
    expect(countsAsSale({ status: "Paid" })).toBe(false);
    expect(countsAsSale({ status: "Paid", isDeleted: null })).toBe(false);
  });
});

it("the money predicate still asks only for paid, live orders", () => {
  expect(netSaleOrderWhere()).toEqual({ status: "Paid", isDeleted: false });
});

describe("seller revenue chart", () => {
  it("plots net, not gross", async () => {
    db.orders.findMany.mockResolvedValue([
      { total: 300, refundedMinor: 7500, refundStatus: "pending", createdAt: new Date() },
      { total: 100, refundedMinor: null, refundStatus: null, createdAt: new Date() },
    ]);
    const series: any = await fetchShopRevenueData("seller-1", "7d");
    const total = series[0].data.reduce((sum: number, p: any) => sum + p.y, 0);
    // 225 + 100. Before this row it was 400.
    expect(total).toBeCloseTo(325, 6);
  });
});

describe("admin revenue chart", () => {
  it("plots net, not gross", async () => {
    db.orders.findMany.mockResolvedValue([
      { total: 200, refundedMinor: 20000, refundStatus: "refunded" },
    ]);
    const series: any = await fetchRevenueData();
    const total = series[0].data.reduce((sum: number, p: any) => sum + p.y, 0);
    expect(total).toBe(0);
  });
});

describe("what must not move", () => {
  it("the seller's orders-today count stays a count over paid orders", async () => {
    db.products.count.mockResolvedValue(0);
    db.orders.count.mockResolvedValue(3);
    db.orders.findMany.mockResolvedValue([]);
    db.shopAnalytics.findUnique.mockResolvedValue({ totalVisitors: 10 });
    db.shops.findUnique.mockResolvedValue({ ratings: 4 });
    await fetchShopStats("seller-1");

    const todayCount = db.orders.count.mock.calls.find(
      (call: any[]) => call[0]?.where?.createdAt,
    );
    expect(todayCount).toBeTruthy();
    expect(todayCount![0].where.status).toBe("Paid");
    // A count of events, not money: no refund columns asked for, and no refund
    // filter added to the where.
    expect(todayCount![0].where.refundStatus).toBeUndefined();
    expect(todayCount![0].where.refundedMinor).toBeUndefined();
  });
});
