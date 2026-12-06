// Row 271: the seller's Cart Abandonment Insights card decayed into a 100%
// conversion claim. Its abandoned read filtered on `isDeleted: false`, and
// `cleanupAbandonedOrders` (order-lifecycle.job.ts) soft-deletes abandoned
// orders after CLEANUP_AGE_DAYS - daily, at 03:00 - while its own comment says
// it preserves them for analytics. So after thirty days every abandoned order
// left the denominator, the paid orders stayed, and the card read "100% of
// checkouts complete" with revenueLost at zero on a shop that still had carts
// left behind.
//
// The fake below is a Prisma stand-in that honours the `where` it is given, so
// the assertion is about the query the controller builds, not about a list the
// test hands it.
jest.mock("@packages/libs/prisma", () => {
  const rows: any[] = [];

  const matches = (row: any, where: any) => {
    if (where.shopId !== undefined && row.shopId !== where.shopId) return false;
    if (where.status !== undefined && row.status !== where.status) return false;
    // The clause under test: `isDeleted: false` is an equality, so it excludes
    // a row carrying true.
    if (where.isDeleted === false && row.isDeleted !== false) return false;
    if (where.createdAt?.gte && row.createdAt < where.createdAt.gte) return false;
    return true;
  };

  return {
    __esModule: true,
    default: {
      __rows: rows,
      shops: { findUnique: async () => ({ id: "shop-1", sellerId: "seller-1" }) },
      orders: {
        findMany: async ({ where }: any) => rows.filter((row) => matches(row, where)),
      },
      products: {
        findMany: async ({ where }: any) =>
          [{ id: "p-1", title: "Kettle" }].filter((p) => where.id.in.includes(p.id)),
      },
    },
  };
});

import prisma from "@packages/libs/prisma";
import { getSellerAbandonmentAnalytics } from "../../apps/order-service/src/controllers/order/analytics";

const DAY = 24 * 60 * 60 * 1000;
const thirtyOneDaysAgo = new Date(Date.now() - 31 * DAY);
const fake = prisma as any;

const order = (id: string, status: string, isDeleted: boolean) => ({
  id,
  shopId: "shop-1",
  status,
  isDeleted,
  createdAt: thirtyOneDaysAgo,
  items: [{ productId: "p-1", quantity: 1, price: 100 }],
});

const call = async () => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await getSellerAbandonmentAnalytics({ seller: { id: "seller-1" } }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  fake.__rows.length = 0;
});

it("counts an abandoned order the cleanup job soft-deleted", async () => {
  // The lifecycle sweep is the only writer of orders.isDeleted = true, and it
  // only touches abandoned rows - this is what the shop's history looks like a
  // month after the carts were given up on.
  fake.__rows.push(order("paid-1", "Paid", false), order("abandoned-1", "abandoned", true));

  const body = await call();

  expect(body.products).toEqual([
    expect.objectContaining({ productId: "p-1", paidCount: 1, abandonedCount: 1, revenueLost: 100 }),
  ]);
  expect(body.products[0].conversionRate).toBe(50);
  expect(body.overallConversionRate).toBe(50);
  expect(body.totalRevenueLost).toBe(100);
});

it("stays under 100% conversion when both orders were soft-deleted", async () => {
  fake.__rows.push(order("paid-1", "Paid", true), order("abandoned-1", "abandoned", true));

  const body = await call();

  expect(body.products[0].abandonedCount).toBe(1);
  expect(body.overallConversionRate).toBeLessThan(100);
});

it("still leaves a soft-deleted paid order out of the paid read", async () => {
  // Deliberate, and the reason the endpoint is display-only: `isDeleted: false`
  // on a money figure is what keeps a removed order out of it. Nothing in the
  // app soft-deletes a paid order today, so this changes no number.
  fake.__rows.push(order("paid-1", "Paid", true), order("abandoned-1", "abandoned", false));

  const body = await call();

  expect(body.products[0].paidCount).toBe(0);
  expect(body.products[0].abandonedCount).toBe(1);
  expect(body.totalRevenueEarned).toBe(0);
});

it("ignores another shop's abandoned orders", async () => {
  const other = { ...order("abandoned-2", "abandoned", true), shopId: "shop-2" };
  fake.__rows.push(other);

  const body = await call();

  expect(body.products).toEqual([]);
  expect(body.overallConversionRate).toBe(0);
});
