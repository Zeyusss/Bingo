// Row 271, kept after row 296 changed the read's shape.
//
// The behaviour pinned here is unchanged: the seller's abandonment figure counts
// the abandoned orders the cleanup job soft-deleted, and keeps the not-deleted
// clause on the paid side. What changed is how the controller asks for them - it
// now sends an aggregation pipeline instead of loading orders with their items -
// so the fake below evaluates that pipeline against seeded documents
// (tests/unit/support/fake-order-aggregate.ts).
jest.mock("@packages/libs/prisma", () => {
  const { fakePrisma } = require("./support/fake-order-aggregate");
  return { __esModule: true, default: fakePrisma };
});

import { getSellerAbandonmentAnalytics } from "../../apps/order-service/src/controllers/order/analytics";
import { reset, state } from "./support/fake-order-aggregate";

const DAY = 24 * 60 * 60 * 1000;
const thirtyOneDaysAgo = new Date(Date.now() - 31 * DAY).toISOString();

const order = (id: string, status: string, isDeleted?: boolean) => ({
  id,
  shopId: "shop-1",
  status,
  ...(isDeleted === undefined ? {} : { isDeleted }),
  createdAt: thirtyOneDaysAgo,
});

const item = (orderId: string, productId: string, quantity: number, price: number) => ({
  orderId,
  productId,
  quantity,
  price,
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
  reset();
  state.products = [{ id: "p-1", title: "Kettle" }];
});

it("counts an abandoned order the cleanup job soft-deleted", async () => {
  // The lifecycle sweep is the only writer of orders.isDeleted = true, and it
  // only touches abandoned rows - this is what the shop's history looks like a
  // month after the carts were given up on.
  state.orders = [order("paid-1", "Paid", false), order("abandoned-1", "abandoned", true)];
  state.items = [item("paid-1", "p-1", 1, 100), item("abandoned-1", "p-1", 1, 100)];

  const body = await call();

  expect(body.products).toEqual([
    expect.objectContaining({ productId: "p-1", paidCount: 1, abandonedCount: 1, revenueLost: 100 }),
  ]);
  expect(body.products[0].conversionRate).toBe(50);
  expect(body.overallConversionRate).toBe(50);
  expect(body.totalRevenueLost).toBe(100);
});

it("stays under 100% conversion when both orders were soft-deleted", async () => {
  state.orders = [order("paid-1", "Paid", true), order("abandoned-1", "abandoned", true)];
  state.items = [item("paid-1", "p-1", 1, 100), item("abandoned-1", "p-1", 1, 100)];

  const body = await call();

  expect(body.products[0].abandonedCount).toBe(1);
  expect(body.overallConversionRate).toBeLessThan(100);
});

it("still leaves a soft-deleted paid order out of the paid read", async () => {
  // Deliberate, and the reason the endpoint is display-only: `isDeleted: false`
  // on a money figure is what keeps a removed order out of it. Nothing in the
  // app soft-deletes a paid order today, so this changes no number.
  state.orders = [order("paid-1", "Paid", true), order("abandoned-1", "abandoned", false)];
  state.items = [item("paid-1", "p-1", 1, 100), item("abandoned-1", "p-1", 1, 100)];

  const body = await call();

  expect(body.products[0].paidCount).toBe(0);
  expect(body.products[0].abandonedCount).toBe(1);
  expect(body.totalRevenueEarned).toBe(0);
});

it("ignores another shop's abandoned orders", async () => {
  state.orders = [{ ...order("abandoned-2", "abandoned", true), shopId: "shop-2" }];
  state.items = [item("abandoned-2", "p-1", 1, 100)];

  const body = await call();

  expect(body.products).toEqual([]);
  expect(body.overallConversionRate).toBe(0);
});
