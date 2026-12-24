// A review counts only while the order behind it still stands: delivered, and
// not since cancelled, refunded or disputed. Zeyad's policy.
const db: any = {
  productReviews: { findMany: jest.fn() },
  shopReviws: { findMany: jest.fn() },
  orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(), findUnique: jest.fn() },
  products: { updateMany: jest.fn() },
  shops: { updateMany: jest.fn() },
};

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));

import {
  STANDING_ORDER_WHERE,
  orderStands,
  recalculateProductRating,
  recalculateShopRating,
  refreshRatingsForOrder,
} from "@packages/libs/ratings/standing-reviews";

beforeEach(() => jest.clearAllMocks());

const paidDelivered = {
  status: "Paid",
  deliveryStatus: "Delivered",
  refundStatus: null,
  deliveryDisputedAt: null,
  isDeleted: false,
};

it("counts an order only while it is delivered and still stands", () => {
  expect(orderStands(paidDelivered)).toBe(true);
  expect(orderStands({ ...paidDelivered, deliveryStatus: "Shipped" })).toBe(false);
  expect(orderStands({ ...paidDelivered, status: "Cancelled" })).toBe(false);
  expect(orderStands({ ...paidDelivered, refundStatus: "refunded" })).toBe(false);
  expect(orderStands({ ...paidDelivered, refundStatus: "disputed" })).toBe(false);
  expect(orderStands({ ...paidDelivered, refundStatus: "pending" })).toBe(false);
  expect(orderStands({ ...paidDelivered, deliveryDisputedAt: new Date() })).toBe(false);
  expect(orderStands({ ...paidDelivered, isDeleted: true })).toBe(false);
});

it("asks for delivered orders that still stand when a review is written", () => {
  expect(STANDING_ORDER_WHERE.status).toBe("Paid");
  expect(STANDING_ORDER_WHERE.deliveryStatus).toBe("Delivered");
  expect(STANDING_ORDER_WHERE.isDeleted).toBe(false);
  // Checkout writes orders without deliveryDisputedAt or refundStatus, and
  // Prisma on Mongo matches neither null nor notIn against an absent field, so
  // both have to accept an absent field explicitly.
  expect(STANDING_ORDER_WHERE.AND).toEqual([
    { OR: [{ deliveryDisputedAt: null }, { deliveryDisputedAt: { isSet: false } }] },
    {
      OR: [
        { refundStatus: { isSet: false } },
        { refundStatus: null },
        { refundStatus: { notIn: ["refunded", "disputed", "pending"] } },
      ],
    },
  ]);
});

it("leaves a refunded buyer's review out of the product rating", async () => {
  db.productReviews.findMany.mockResolvedValue([
    { userId: "kept", rating: 5 },
    { userId: "refunded", rating: 1 },
  ]);
  db.orders.findMany.mockResolvedValue([{ userId: "kept" }]);

  const rating = await recalculateProductRating(db, "p1");

  expect(rating).toBe(5);
  expect(db.products.updateMany).toHaveBeenCalledWith({
    where: { id: "p1" },
    data: { ratings: 5 },
  });
  // only the buyers who reviewed are looked up, and only their standing orders
  const where = db.orders.findMany.mock.calls[0][0].where;
  // The owner filter rides inside `AND` now, because the read names both types the column can
  // hold; the batch form it was asked about is unchanged.
  expect(where.AND.at(-1)).toEqual({ userId: { in: ["kept", "refunded"] } });
  expect(where.items).toEqual({ some: { productId: "p1" } });
  expect(where.deliveryStatus).toBe("Delivered");
});

it("gives a product with no standing review no rating instead of a fake average", async () => {
  db.productReviews.findMany.mockResolvedValue([{ userId: "refunded", rating: 1 }]);
  db.orders.findMany.mockResolvedValue([]);

  expect(await recalculateProductRating(db, "p1")).toBe(0);
  expect(db.products.updateMany).toHaveBeenCalledWith({
    where: { id: "p1" },
    data: { ratings: 0 },
  });
});

it("leaves a refunded buyer's review out of the shop rating", async () => {
  db.shopReviws.findMany.mockResolvedValue([
    { userId: "kept", rating: 4 },
    { userId: "refunded", rating: 2 },
  ]);
  db.orders.findMany.mockResolvedValue([{ userId: "kept" }]);

  expect(await recalculateShopRating(db, "s1")).toBe(4);
  expect(db.orders.findMany.mock.calls[0][0].where.shopId).toBe("s1");
  expect(db.shops.updateMany).toHaveBeenCalledWith({
    where: { id: "s1" },
    data: { ratings: 4 },
  });
});

it("refreshes every product in an order and its shop when the order changes", async () => {
  db.orders.findUnique.mockResolvedValue({
    shopId: "s1",
    items: [{ productId: "p1" }, { productId: "p2" }, { productId: "p1" }],
  });
  db.productReviews.findMany.mockResolvedValue([]);
  db.shopReviws.findMany.mockResolvedValue([]);

  await refreshRatingsForOrder(db, "o1");

  expect(db.productReviews.findMany.mock.calls.map((call: any) => call[0].where.productsId)).toEqual([
    "p1",
    "p2",
  ]);
  expect(db.shopReviws.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { shopsId: "s1", ...{ OR: [{ hidden: { not: true } }, { hidden: { isSet: false } }] } } }),
  );
});
