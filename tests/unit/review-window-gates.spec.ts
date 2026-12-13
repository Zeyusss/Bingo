// The window is a gate on three writes, not a sentence: create, change and delete all read it,
// because deleting and re-posting is how a review was changed before there was an update path.
//
// The database holds zero reviews, so nothing here is a migration; these cases are the shapes the
// gate will meet from the next review written.
const db: any = {
  products: { findUnique: jest.fn() },
  order_items: { findMany: jest.fn() },
  order_events: { findMany: jest.fn() },
  productReviews: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  shops: { findUnique: jest.fn(), updateMany: jest.fn() },
};

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));

jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  ...jest.requireActual("@packages/libs/ratings/standing-reviews"),
  recalculateProductRating: jest.fn(async () => undefined),
}));

import {
  createProductReview,
  deleteProductReview,
  getUserProductReview,
  updateProductReview,
} from "../../apps/product-service/src/controllers/product/reviews";

const pid = "64b7f0f0f0f0f0f0f0f0f0f0";
const rid = "64b7f0f0f0f0f0f0f0f0f0f9";
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

const deliveredOrder = (deliveredAt: Date | null, confirmedAt: Date | null = null) => ({
  order: { id: "o1", deliveredAt, deliveryConfirmedAt: confirmedAt },
});

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findUnique.mockResolvedValue({
    shopId: "shop1",
    Shop: { sellerId: "s1", sellers: { email: "seller@bingo.test" } },
  });
  db.order_events.findMany.mockResolvedValue([]);
  db.productReviews.findFirst.mockResolvedValue(null);
  db.productReviews.create.mockResolvedValue({ id: rid, rating: 5, reviews: "Great" });
  db.productReviews.update.mockResolvedValue({ id: rid, rating: 4, reviews: "Changed" });
  db.productReviews.delete.mockResolvedValue({ id: rid });
});

const createReq = () =>
  ({ body: { productId: pid, rating: 5, reviews: "Great" }, user: { id: "u1", email: "b@b.c" } }) as any;

it("refuses a review whose window has closed, and names the day it closed", async () => {
  db.order_items.findMany.mockResolvedValue([deliveredOrder(daysAgo(200))]);
  const next = jest.fn();

  await createProductReview(createReq(), {} as any, next);

  const error = next.mock.calls[0][0];
  expect(error.message).toContain("That window has closed");
  // The date, not only the fact: a buyer told "closed" cannot tell whether they missed it by a
  // day or by a year.
  expect(error.message).toMatch(/until \d{1,2} \w+ \d{4}/);
  expect(db.productReviews.create).not.toHaveBeenCalled();
});

it("accepts a review inside the window", async () => {
  db.order_items.findMany.mockResolvedValue([deliveredOrder(daysAgo(10))]);
  const next = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

  await createProductReview(createReq(), res as any, next);

  expect(next).not.toHaveBeenCalled();
  expect(db.productReviews.create).toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
});

it("accepts a review on a delivered order that carries no date at all, and does not invent one", async () => {
  db.order_items.findMany.mockResolvedValue([deliveredOrder(null)]);
  const next = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

  await createProductReview(createReq(), res as any, next);

  // The log is asked, and answers nothing: two thirds of the delivered orders in the landing
  // database are in this state, so the window does not apply rather than closing on a guess.
  expect(db.order_events.findMany).toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  expect(db.productReviews.create).toHaveBeenCalled();
});

it("uses the log's delivered event when the column is empty, so the window can bite without one", async () => {
  db.order_items.findMany.mockResolvedValue([deliveredOrder(null)]);
  db.order_events.findMany.mockResolvedValue([
    { orderId: "o1", seq: 1, kind: "order_placed", at: daysAgo(300) },
    { orderId: "o1", seq: 2, kind: "delivered", at: daysAgo(150) },
  ]);
  const next = jest.fn();

  await createProductReview(createReq(), {} as any, next);

  expect(next.mock.calls[0][0].message).toContain("That window has closed");
  expect(db.productReviews.create).not.toHaveBeenCalled();
});

it("reads the log even when the buyer's confirmation is on the row, because the log outranks it", async () => {
  // The two shapes the filter used to skip. Both carry a confirmation and no `deliveredAt`, which
  // is exactly the row the old filter refused to ask the log about.
  const DAY = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  db.order_items.findMany.mockResolvedValue([deliveredOrder(null, ago(50))]);
  db.order_events.findMany.mockResolvedValue([
    { orderId: "o1", seq: 1, kind: "delivered", at: ago(150) },
  ]);
  const closed = jest.fn();
  await createProductReview(createReq(), {} as any, closed);

  expect(db.order_events.findMany).toHaveBeenCalled();
  // Delivered 150 days ago against a 100-day window: refused, even though the confirmation is 50
  // days old and would have made the window look open.
  expect(closed.mock.calls[0][0].message).toContain("That window has closed");
  expect(db.productReviews.create).not.toHaveBeenCalled();

  jest.clearAllMocks();
  db.products.findUnique.mockResolvedValue({
    shopId: "shop1",
    Shop: { sellerId: "s1", sellers: { email: "seller@bingo.test" } },
  });
  db.productReviews.findFirst.mockResolvedValue(null);
  db.productReviews.create.mockResolvedValue({ id: rid });

  db.order_items.findMany.mockResolvedValue([deliveredOrder(null, ago(150))]);
  db.order_events.findMany.mockResolvedValue([
    { orderId: "o1", seq: 1, kind: "delivered", at: ago(50) },
  ]);
  const open = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await createProductReview(createReq(), res as any, open);

  // Delivered 50 days ago: accepted, even though the confirmation is 150 days old.
  expect(open).not.toHaveBeenCalled();
  expect(db.productReviews.create).toHaveBeenCalled();
});

it("refuses a change after the window, so the review cannot be rewritten later", async () => {
  db.productReviews.findFirst.mockResolvedValue({ id: rid, productsId: pid, userId: "u1" });
  db.order_items.findMany.mockResolvedValue([deliveredOrder(daysAgo(400))]);
  const next = jest.fn();

  await updateProductReview(
    { body: { reviewId: rid, rating: 1, reviews: "Changed my mind" }, user: { id: "u1" } } as any,
    {} as any,
    next,
  );

  expect(next.mock.calls[0][0].message).toContain("can no longer be changed or deleted");
  expect(db.productReviews.update).not.toHaveBeenCalled();
});

it("changes the review in place inside the window, keeping its id", async () => {
  db.productReviews.findFirst.mockResolvedValue({ id: rid, productsId: pid, userId: "u1" });
  db.order_items.findMany.mockResolvedValue([deliveredOrder(daysAgo(20))]);
  const next = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

  await updateProductReview(
    { body: { reviewId: rid, rating: 4, reviews: "Changed" }, user: { id: "u1" } } as any,
    res as any,
    next,
  );

  expect(next).not.toHaveBeenCalled();
  expect(db.productReviews.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: rid }, data: { rating: 4, reviews: "Changed" } }),
  );
  expect(res.status).toHaveBeenCalledWith(200);
});

it("refuses a delete after the window, because delete-and-repost is the change path", async () => {
  db.productReviews.findFirst.mockResolvedValue({ id: rid, productsId: pid, userId: "u1" });
  db.order_items.findMany.mockResolvedValue([deliveredOrder(daysAgo(365))]);
  const next = jest.fn();

  await deleteProductReview(
    { body: { reviewId: rid }, user: { id: "u1" } } as any,
    {} as any,
    next,
  );

  expect(next.mock.calls[0][0].message).toContain("can no longer be changed or deleted");
  expect(db.productReviews.delete).not.toHaveBeenCalled();
});

it("answers the page with the window, so the button and the server cannot disagree", async () => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

  db.order_items.findMany.mockResolvedValue([deliveredOrder(daysAgo(10))]);
  await getUserProductReview({ params: { id: pid }, user: { id: "u1" } } as any, res as any, jest.fn());
  const open = res.json.mock.calls[0][0].reviewWindow;
  expect(open.open).toBe(true);
  expect(open.closesAt).toBeInstanceOf(Date);

  res.json.mockClear();
  db.order_items.findMany.mockResolvedValue([deliveredOrder(daysAgo(200))]);
  await getUserProductReview({ params: { id: pid }, user: { id: "u1" } } as any, res as any, jest.fn());
  const closed = res.json.mock.calls[0][0].reviewWindow;
  expect(closed.open).toBe(false);
  expect(closed.closesAt).toBeInstanceOf(Date);

  res.json.mockClear();
  db.order_items.findMany.mockResolvedValue([]);
  await getUserProductReview({ params: { id: pid }, user: { id: "u1" } } as any, res as any, jest.fn());
  // null, not false: nothing can be written yet is a different answer from a window that closed.
  expect(res.json.mock.calls[0][0].reviewWindow.open).toBeNull();
});
