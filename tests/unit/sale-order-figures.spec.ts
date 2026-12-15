// Figures that mean "sold" counted orders nobody paid for, at three sites.
//
// 1. The seller's top-selling products read order_items with no order filter at
//    all, so abandoned, cancelled and pending_payment lines counted as sold
//    units and as revenue, and a product could rank first on carts nobody paid.
// 2. The admin customer panel totalled every order on the account, so support
//    read a lifetime value that included checkouts the buyer never completed.
// 3. Orders Today on both dashboards was a createdAt window with no status
//    filter, so pending_payment, cash-on-delivery Pending, Cancelled and
//    abandoned all counted.
//
// All three now filter on the one shared definition of an order that counts as
// a sale. Each test below fails on the code before it.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn(), findMany: jest.fn() },
    products: { findMany: jest.fn(), count: jest.fn() },
    orders: { findMany: jest.fn(), count: jest.fn(), aggregate: jest.fn(), aggregateRaw: jest.fn() },
    order_items: { findMany: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
    users: { findUnique: jest.fn(), count: jest.fn() },
    sellers: { findMany: jest.fn() },
    $runCommandRaw: jest.fn(),
  },
}));
jest.mock("@packages/libs/kafka", () => ({ kafka: {}, kafkaEnabled: false }));
jest.mock("../../apps/admin-service/src/utils/name-email", () => ({
  checkNameEmail: jest.fn(),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(),
}));

import fs from "fs";
import path from "path";
import prisma from "@packages/libs/prisma";
import {
  SALE_ORDER_STATUS,
  saleOrderWhere,
} from "../../packages/utils/order-status";
import {
  fetchShopStats,
  fetchShopTopSellingProducts,
} from "../../apps/seller-service/src/utils/dashboardData";
import { fetchSystemStats } from "../../apps/admin-service/src/utils/dashboardData";
import { getUserDetails } from "../../apps/admin-service/src/controllers/admin/users";

const db = prisma as any;
const uid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// Apply the where the code built to plain rows. The point of the behavioural
// test is what the filter does to a row, not only the shape it was built in.
const orderClauseOf = (where: any) => where?.order ?? where;

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop1" });
  db.shops.findMany.mockResolvedValue([]);
  db.products.findMany.mockResolvedValue([
    { id: "p1", title: "Lamp", category: "home", ratings: 4, images: [] },
  ]);
  db.products.count.mockResolvedValue(0);
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
  db.orders.aggregate.mockResolvedValue({ _sum: { total: 0 } });
  // The shop scope's raw read: this shop's orders are all keyed as ObjectId, so the anomalous
  // set is empty. What a shop keyed both ways does is pinned in
  // seller-dashboard-both-shop-key-types.spec.ts.
  db.orders.aggregateRaw.mockResolvedValue([]);
  db.order_items.findMany.mockResolvedValue([
    { productId: "p1", quantity: 2, price: 100 },
  ]);
  db.shopAnalytics.findUnique.mockResolvedValue(null);
  db.users.findUnique.mockResolvedValue(null);
  db.users.count.mockResolvedValue(0);
  db.sellers.findMany.mockResolvedValue([]);
  db.$runCommandRaw.mockResolvedValue({ ok: 1 });
});

describe("the one definition", () => {
  it("is a single paid status, exported once", () => {
    expect(SALE_ORDER_STATUS).toBe("Paid");
    expect(saleOrderWhere()).toEqual({ status: "Paid", isDeleted: false });
    // The documented exception, for a figure that has to keep counting money that
    // was taken even for an order since removed from the record.
    expect(saleOrderWhere({ includeDeleted: true })).toEqual({ status: "Paid" });

    const roots = ["apps", "packages"];
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (/export const SALE_ORDER_STATUS/.test(text)) hits.push(full);
        }
      }
    };
    roots.forEach(walk);
    expect(hits).toEqual(["packages/utils/order-status.ts"]);
  });

  it("is what the three sites import, rather than their own status string", () => {
    for (const file of [
      "apps/seller-service/src/utils/dashboardData.ts",
      "apps/admin-service/src/utils/dashboardData.ts",
      "apps/admin-service/src/controllers/admin/users.ts",
    ]) {
      const text = fs.readFileSync(file, "utf8");
      expect(text).toMatch(/from "@packages\/utils\/order-status"/);
    }
  });
});

describe("seller dashboard, top-selling products", () => {
  it("asks for order lines whose order took money, then for those orders' own lines", async () => {
    db.order_items.findMany.mockResolvedValueOnce([
      {
        id: "l1",
        productId: "p1",
        quantity: 1,
        price: 100,
        order: { id: "o1", total: 100, refundedMinor: null, refundStatus: null },
      },
    ]);
    db.order_items.findMany.mockResolvedValueOnce([
      { id: "l1", orderId: "o1", price: 100, quantity: 1 },
    ]);

    await fetchShopTopSellingProducts("seller1");

    expect(db.order_items.findMany).toHaveBeenCalledTimes(2);
    // The first read is the sale lines. The pair, not just the status:
    // saleOrderWhere excludes soft-deleted orders by default, so a removed order's
    // lines stop counting as sold units here too.
    expect(orderClauseOf(db.order_items.findMany.mock.calls[0][0].where)).toEqual({
      status: "Paid",
      isDeleted: false,
    });
    // The second is the denominator's own read, keyed on the orders the first one
    // found, so a deleted product's line still counts toward what its order was
    // worth.
    expect(db.order_items.findMany.mock.calls[1][0].where).toEqual({ orderId: { in: ["o1"] } });
    // The dedup that keeps a mocked prisma from double-counting is keyed on id, so
    // the select has to carry it: without this, dropping id from the select doubles
    // every denominator with the rest of the suite still green.
    expect(db.order_items.findMany.mock.calls[1][0].select).toEqual(
      expect.objectContaining({ id: true })
    );
  });

  it("does not count an abandoned or cancelled line as sold", async () => {
    await fetchShopTopSellingProducts("seller1");
    const where = db.order_items.findMany.mock.calls[0][0].where;
    const clause = orderClauseOf(where);

    const rows = [
      { productId: "p1", quantity: 2, price: 100, order: { status: "Paid" } },
      { productId: "p1", quantity: 5, price: 100, order: { status: "abandoned" } },
      { productId: "p1", quantity: 3, price: 100, order: { status: "Cancelled" } },
      { productId: "p1", quantity: 7, price: 100, order: { status: "pending_payment" } },
    ];
    const counted = rows.filter(
      (row) => !clause || row.order.status === clause.status,
    );
    const soldUnits = counted.reduce((sum, row) => sum + row.quantity, 0);
    const revenue = counted.reduce((sum, row) => sum + row.quantity * row.price, 0);

    expect(soldUnits).toBe(2);
    expect(revenue).toBe(200);
  });
});

describe("seller dashboard, orders today", () => {
  it("counts only orders that took money", async () => {
    await fetchShopStats("seller1");

    const ordersToday = db.orders.count.mock.calls[0][0].where;
    expect(ordersToday.status).toBe("Paid");
    // The shop scope sits in AND rather than at the top level: a second top-level arm would
    // replace the search filter's own OR, and the scope has to sit beside it instead. This shop's
    // rows are all keyed as ObjectId, so the anomalous branch is the bare shop id.
    expect(ordersToday.shopId).toBeUndefined();
    expect(ordersToday.AND).toEqual([{ shopId: "shop1" }]);
    expect(ordersToday.createdAt).toBeDefined();
  });
});

describe("admin dashboard, orders today", () => {
  it("counts only orders that took money", async () => {
    db.users.count.mockResolvedValue(3);
    db.sellers.findMany.mockResolvedValue([{ id: "s1" }]);
    db.shops.findMany.mockResolvedValue([{ id: "shop1" }]);

    // The module's database ping races a 3s timer that it never clears; fake
    // timers keep that timer from holding the suite open after the test.
    jest.useFakeTimers();
    const stats = await fetchSystemStats();
    jest.useRealTimers();

    const ordersToday = db.orders.count.mock.calls[0][0].where;
    expect(ordersToday.status).toBe("Paid");
    expect(ordersToday.createdAt).toBeDefined();
    expect(stats.ordersToday).toBe(0);
  });
});

describe("admin customer panel, lifetime value", () => {
  it("totals only the paid orders and still returns every order", async () => {
    const orders = [
      { id: "o1", status: "Paid", total: 100 },
      { id: "o2", status: "pending_payment", total: 50 },
      { id: "o3", status: "Cancelled", total: 20 },
      { id: "o4", status: "abandoned", total: 30 },
    ];
    db.users.findUnique.mockResolvedValue({ id: uid, name: "Buyer", orders });
    const res = makeRes();

    await getUserDetails({ params: { userId: uid } } as any, res, jest.fn());

    const payload = res.json.mock.calls[0][0];
    expect(payload.user.ordersSummary).toEqual({
      paidOrders: 1,
      paidTotal: 100,
    });
    expect(payload.user.orders).toHaveLength(4);
  });
});
