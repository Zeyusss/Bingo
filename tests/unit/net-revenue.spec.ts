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
    // Declared, not defaulted: the money readers now ask the payment for an uncleared drift, and a
    // double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) },
    orders: {
      findMany: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
      aggregateRaw: jest.fn(),
    },
    order_items: { findMany: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    products: { count: jest.fn(), findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { netRevenueOf, reportedRevenueOf, atRiskOf, refundOwedOf, refundStillOwedMinor, countsAsSale, netSaleOrderWhere, NET_MONEY_SELECT } from "@packages/utils/order-status";
import { fetchShopRevenueData, fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";
import { fetchRevenueData } from "../../apps/admin-service/src/utils/dashboardData";
import { guardSharedDouble } from "../helpers/shared-double-guard";

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.count.mockReset();
  db.products.count.mockReset();
  db.shopAnalytics.findUnique.mockReset();
  db.shops.findUnique.mockReset();
  db.orders.findMany.mockReset();
  // The shop scope's raw read: this shop's orders are all keyed as ObjectId, so the anomalous
  // set is empty. What a shop keyed both ways does is pinned in
  // seller-dashboard-both-shop-key-types.spec.ts.
  db.orders.aggregateRaw.mockResolvedValue([]);
});
// The mocked client is created once at module load and never re-created, so its members outlive a
// case. This call sits after the file's own beforeEach so the guard compares the state a case
// actually starts from; orders.aggregateRaw is put back there and is not watched.
guardSharedDouble("net-revenue client", prisma as any, [
  "payment_drifts.findMany",
  "orders.aggregate",
  "order_items.findMany",
  "products.findMany",
]);

describe("netRevenueOf", () => {
  it("keeps an untouched sale at its total", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: null, refundStatus: null, refundSettledMinor: null, refundUnattributedAt: null })).toBe(300);
  });

  it("keeps a partial refund under a status that has not settled", () => {
    // Row 840. "pending" means the provider has not paid it back yet, so nothing
    // has gone back: the amount is a reservation, and subtracting it showed money
    // as returned before anyone sent it. This used to read 225.
    expect(netRevenueOf({ total: 300, refundedMinor: 7500, refundStatus: "pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(300);
  });

  it("nets a full refund recorded before the amount column existed to zero", () => {
    // Rows written before refundedMinor carry the status and not the amount; the
    // status is the only record that the money went back.
    expect(netRevenueOf({ total: 300, refundedMinor: null, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null })).toBe(0);
  });

  it("keeps full value when a refund was recorded but nothing is confirmed back", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: null, refundStatus: "manual_pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(300);
  });

  it("does not subtract the whole total the writer reserves on a committed refund", () => {
    // refundRecord(false, 300) writes the whole order total into refundedMinor
    // with the status "pending": that is the reservation a later case decision is
    // capped against, not money that has gone back. Before this case, the chart
    // showed this order at 0 while the buyer still had their money.
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(300);
  });

  it("treats a reserved total under the manual statuses the same way", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "manual", refundSettledMinor: null, refundUnattributedAt: null })).toBe(300);
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "manual_pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(300);
  });

  it("reads a settled refund above the total as negative, with no clamp", () => {
    // Row 840. Money went out that the shop never took in. Flattening it to zero
    // hides the one anomaly on this page that most needs seeing.
    expect(netRevenueOf({ total: 300, refundedMinor: 30001, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null })).toBeCloseTo(-0.01, 6);
  });

  it("keeps an amount above the total under a status that has not settled", () => {
    // Nothing has gone back while the status says it is still in flight, so the
    // order keeps its value whatever the recorded amount says. This used to read
    // 0 through the clamp.
    expect(netRevenueOf({ total: 300, refundedMinor: 30001, refundStatus: "pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(300);
  });

  // Row 840, the four cases on an order of total 100. Each one is a figure the
  // payments page and the revenue card print.
  it("reads a hand refund decision as money still held, not returned", () => {
    // manual_pending with 40 recorded is a reservation: case-decision writes the
    // amount before anyone sends it.
    expect(netRevenueOf({ total: 100, refundedMinor: 4000, refundStatus: "manual_pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(100);
  });

  it("reads a queued refund as held until it settles", () => {
    expect(netRevenueOf({ total: 100, refundedMinor: 3000, refundStatus: "pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(100);
  });

  it("reads a chargeback as revenue with the money at risk beside it", () => {
    expect(netRevenueOf({ total: 100, refundedMinor: null, refundStatus: "disputed", refundSettledMinor: null, refundUnattributedAt: null })).toBe(100);
    expect(atRiskOf({ total: 100, refundedMinor: null })).toBe(100);
    // 40 recorded on a disputed row is the writer's reservation, not money back,
    // so the bank can still take the whole 100.
    expect(atRiskOf({ total: 100, refundedMinor: 4000 })).toBe(100);
  });

  it("prices a chargeback the bank decided at nothing on the reported figure", () => {
    // Row 1267. The loss is money the bank took, so it is not revenue the seller kept.
    // The open dispute beside it keeps its full value, because nothing is taken yet.
    expect(
      reportedRevenueOf({
        total: 500,
        refundedMinor: null,
        refundStatus: "disputed",
        chargebackLostMinor: 50000, refundSettledMinor: null, refundUnattributedAt: null }, null),
    ).toBe(0);
    expect(
      reportedRevenueOf({
        total: 500,
        refundedMinor: null,
        refundStatus: "disputed",
        chargebackLostMinor: 20000, refundSettledMinor: null, refundUnattributedAt: null }, null),
    ).toBe(300);
    expect(reportedRevenueOf({ total: 500, refundedMinor: null, refundStatus: "disputed", refundSettledMinor: null, refundUnattributedAt: null }, null)).toBe(500);
    // The refund rules already took this row to nothing, and the loss must not take it
    // below: the same money is not counted twice.
    expect(
      reportedRevenueOf({
        total: 500,
        refundedMinor: 50000,
        refundStatus: "refunded",
        chargebackLostMinor: 50000, refundSettledMinor: null, refundUnattributedAt: null }, null),
    ).toBe(0);
  });

  it("prices a row that carries a settled refund AND a recorded loss from the net, not the total", () => {
    // The only shape where the reported base and the order total differ: money that has
    // already gone back, and a loss recorded after it. Priced from the total the figure
    // would hand the refunded money back as revenue, overstating by exactly what the
    // provider paid out. The reviewer's mutation - pricing from the total, keeping the
    // loss subtraction and the zero guard - passed the whole suite before this case
    // existed, because no other row here carries a positive net and a loss at once.
    const settledThenLost = {
      total: 500,
      refundedMinor: 30000,
      refundStatus: "refunded",
      chargebackLostMinor: 10000,
      refundSettledMinor: null,
      refundUnattributedAt: null,
    };
    expect(netRevenueOf(settledThenLost)).toBe(200);
    expect(reportedRevenueOf(settledThenLost, null)).toBe(100);
  });

  it("keeps the loss out of the pricing figure the ledger plans from", () => {
    // This one is the guard on the shape rather than on a number: `netRevenueOf` prices
    // `sellerEarning`, and `earningEntryFor` plans the wallet's credit from that, so a
    // loss netted here would silently change what the ledger writes. The seller's
    // screens read `reportedRevenueOf` instead.
    const lostRow = {
      total: 500,
      refundedMinor: null,
      refundStatus: "disputed",
      chargebackLostMinor: 50000,
      refundSettledMinor: null,
      refundUnattributedAt: null,
    };
    expect(netRevenueOf(lostRow)).toBe(500);
  });

  it("carries the recorded loss in the select the revenue readers use", () => {
    // Pinned because the fix is two files: without the field in this select the
    // reported figure is never handed a loss and every screen prices it at the full
    // order, while the arithmetic above still passes.
    expect(NET_MONEY_SELECT.chargebackLostMinor).toBe(true);
  });

  it("carries the base its cap was written beside, so the page prices what the ledger pays", () => {
    // Row 1300. The payments page prints `refundStillOwedMinor`, and on a row whose cap
    // records the marker it was written beside that is the cap less what settled since
    // it. Without the base in this select the same row falls to the absent-base arm and
    // prices the order's whole history against one cap - 800.00 where the ledger pays
    // 600.00 - which is the disagreement the column exists to end.
    expect(NET_MONEY_SELECT.refundSettledBaseMinor).toBe(true);
    const row: Record<string, any> = {
      total: 1000,
      refundOwedMinor: 80000,
      refundSettledMinor: 20000,
      refundSettledBaseMinor: 0,
    };
    const projected: Record<string, any> = {};
    for (const key of Object.keys(NET_MONEY_SELECT)) if (key in row) projected[key] = row[key];
    expect(refundStillOwedMinor(projected)).toBe(60000);
    // And the arm it would otherwise take, so the number above is not a coincidence.
    const { refundSettledBaseMinor: _base, ...unbased } = projected;
    expect(refundStillOwedMinor(unbased)).toBe(80000);
  });

  it("reads an over-refund of 120 on a 100 order as -20", () => {
    expect(netRevenueOf({ total: 100, refundedMinor: 12000, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null })).toBe(-20);
  });

  it("keeps the exactly-the-total reservation reading as held", () => {
    // The case that already worked, and the one a bare "subtract the amount" rule
    // would break.
    expect(netRevenueOf({ total: 100, refundedMinor: 10000, refundStatus: "manual_pending", refundSettledMinor: null, refundUnattributedAt: null })).toBe(100);
  });

  it("subtracts the same total once the refund is confirmed", () => {
    expect(netRevenueOf({ total: 300, refundedMinor: 30000, refundStatus: "refunded", refundSettledMinor: null, refundUnattributedAt: null })).toBe(0);
  });

  it("counts nothing for a refund the row cannot attribute, rather than the full total", () => {
    // refundUnattributedAt says the money moved but this order cannot say how
    // much: full value is the overstating direction.
    expect(
      netRevenueOf({
        total: 300,
        refundedMinor: null,
        refundStatus: null,
        refundUnattributedAt: new Date("2026-12-01T00:00:00Z"), refundSettledMinor: null }),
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
      // Row 840: the 75 on this order is a queued refund that has not settled, so
      // it is still the shop's money. The chart read 325 before this row and 400
      // before the row that first netted it.
      { total: 300, refundedMinor: 7500, refundStatus: "pending", createdAt: new Date() },
      { total: 100, refundedMinor: null, refundStatus: null, createdAt: new Date() },
    ]);
    const series: any = await fetchShopRevenueData("seller-1", "7d");
    const total = series[0].data.reduce((sum: number, p: any) => sum + p.y, 0);
    expect(total).toBeCloseTo(400, 6);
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
    db.shops.findUnique.mockResolvedValue({ id: "shop-1", ratings: 4 });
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

describe("atRiskOf and refundOwedOf", () => {
  it("at risk is the whole order, because a reservation is not money back", () => {
    expect(atRiskOf({ total: 100, refundedMinor: null })).toBe(100);
    // Every non-zero refundedMinor a disputed row can hold is the writer's
    // reservation: a settled refund writes "refunded" on the order in the same
    // transaction, the dispute stamp skips a refunded order and the chargeback
    // handler skips a disputed one. The two states cannot share a row, so the
    // bank can take the whole order and 40 recorded is a promise, not 40 back.
    expect(atRiskOf({ total: 100, refundedMinor: 4000 })).toBe(100);
    expect(atRiskOf({ total: 100, refundedMinor: 10000 })).toBe(100);
    expect(atRiskOf({ total: 100, refundedMinor: 12000 })).toBe(100);
    // No total is nothing at risk, and never a negative.
    expect(atRiskOf({ total: null })).toBe(0);
  });

  it("owed is the reservation until the refund settles, and never on a dispute", () => {
    expect(refundOwedOf({ refundStatus: "manual_pending", refundOwedMinor: 4000 })).toBe(40);
    expect(refundOwedOf({ refundStatus: "pending", refundOwedMinor: 3000 })).toBe(30);
    // A settled refund owes nothing, even if the column outlived it.
    expect(refundOwedOf({ refundStatus: "refunded", refundOwedMinor: 4000 })).toBe(0);
    // The bank is holding that money. A seller cannot send a refund into a
    // chargeback, so it is not a debt to put in front of them as one to send.
    expect(refundOwedOf({ refundStatus: "disputed", refundOwedMinor: 4000 })).toBe(0);
    expect(refundOwedOf({ refundStatus: null, refundOwedMinor: null })).toBe(0);
  });
});
