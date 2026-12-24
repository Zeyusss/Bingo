// A review is written on a delivered order, not on a payment: the buyer has to
// have the thing in hand, and an order that was cancelled, refunded or disputed
// never earns one.
const db: any = {
  products: { findUnique: jest.fn() },
  order_items: { findFirst: jest.fn(), findMany: jest.fn() },
  order_events: { findMany: jest.fn(async () => []) },
  productReviews: { findFirst: jest.fn(), create: jest.fn() },
  orders: { aggregateRaw: jest.fn(async () => []), findFirst: jest.fn() },
  shops: { findUnique: jest.fn(), updateMany: jest.fn() },
  shopReviws: { findFirst: jest.fn(), create: jest.fn(), delete: jest.fn() },
};

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));

import { createProductReview } from "../../apps/product-service/src/controllers/product/reviews";
import { createShopReview } from "../../apps/seller-service/src/controllers/seller/reviews";

const pid = "64b7f0f0f0f0f0f0f0f0f0f0";
const shopId = "64b7f0f0f0f0f0f0f0f0f0f1";

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findUnique.mockResolvedValue({
    shopId,
    Shop: { sellerId: "s1", sellers: { email: "seller@bingo.test" } },
  });
  db.shops.findUnique.mockResolvedValue({
    sellerId: "s1",
    sellers: { email: "seller@bingo.test" },
  });
});

it("looks for a delivered, standing order before accepting a product review", async () => {
  // The gate reads every delivered order of the product now, because the window is measured per
  // order and a buyer who bought twice may review inside either purchase's window.
  db.order_items.findMany.mockResolvedValue([]);
  const next = jest.fn();

  await createProductReview(
    { body: { productId: pid, rating: 5, reviews: "Great" }, user: { id: "u1", email: "b@b.c" } } as any,
    {} as any,
    next,
  );

  const where = db.order_items.findMany.mock.calls[0][0].where;
  expect(where.productId).toBe(pid);
  expect(where.order.userId).toBe("u1");
  expect(where.order.status).toBe("Paid");
  expect(where.order.deliveryStatus).toBe("Delivered");
  // checkout writes orders without refundStatus / deliveryDisputedAt, so the filter must accept them absent
  expect(JSON.stringify(where.order.AND)).toContain('"refundStatus":{"isSet":false}');
  expect(JSON.stringify(where.order.AND)).toContain('"deliveryDisputedAt":{"isSet":false}');
  expect(next.mock.calls[0][0].message).toMatch(/delivered/i);
  expect(db.productReviews.create).not.toHaveBeenCalled();
});

it("looks for a delivered, standing order before accepting a shop review", async () => {
  db.orders.findFirst.mockResolvedValue(null);
  const next = jest.fn();

  await createShopReview(
    { body: { shopId, rating: 5, reviews: "Great shop" }, user: { id: "u1", email: "b@b.c" } } as any,
    {} as any,
    next,
  );

  // The owner column rides inside `AND` now, so the premises are read from where the scope put
  // them: the shop and the delivered status still have to be asked, and the buyer's own id is
  // asked as one of the two arms the column can hold.
  const where = db.orders.findFirst.mock.calls[0][0].where;
  expect(where.AND.at(-1)).toEqual({ userId: "u1" });
  expect(where.shopId).toBe(shopId);
  expect(where.deliveryStatus).toBe("Delivered");
  expect(next.mock.calls[0][0].message).toMatch(/delivery/i);
  expect(db.shopReviws.create).not.toHaveBeenCalled();
});
