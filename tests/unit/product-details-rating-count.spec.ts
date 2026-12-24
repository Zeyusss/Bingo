// "4.5 (12 customer reviews)": the stars come from products.ratings, which is
// the average over the reviews whose buyer still has a standing order
// (standingProductReviews), while the count beside them was the length of the
// first page of every public review. The two described different sets, and the
// count could never exceed ten. The product details response now carries
// `ratingsCount` from the same function the average is computed with.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findFirst: jest.fn(), updateMany: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    productReviews: { findMany: jest.fn(), count: jest.fn() },
    orders: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getProductDetails } from "../../apps/product-service/src/controllers/product/products";
import { recalculateProductRating } from "@packages/libs/ratings/standing-reviews";
import { PUBLIC_REVIEW_WHERE } from "@packages/libs/reviews/moderation";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockResolvedValue([{ id: "seller-1" }]);
  db.shops.findMany.mockResolvedValue([{ id: "shop-1" }]);
  db.products.findFirst.mockResolvedValue({
    id: "p1",
    slug: "lamp",
    detailed_description: "<p>x</p>",
    Shop: { id: "shop-1", avatar: null },
    images: [],
  });
  // One standing 5-star review and two 1-star reviews whose buyers' orders no
  // longer stand (refunded or disputed): all three are public.
  db.productReviews.findMany.mockResolvedValue([
    { userId: "u1", rating: 5 },
    { userId: "u2", rating: 1 },
    { userId: "u3", rating: 1 },
  ]);
  db.orders.findMany.mockResolvedValue([{ userId: "u1" }]);
  db.productReviews.count.mockResolvedValue(3);
});

it("counts the reviews the average is over, not every public review", async () => {
  const res = makeRes();
  await getProductDetails({ params: { slug: "lamp" } } as any, res, jest.fn());

  const { product } = res.json.mock.calls[0][0];
  expect(product.ratingsCount).toBe(1);
  // And the total the page shows beside it counts every public review, which is
  // the set the list under the stars shows.
  expect(product.reviewsCount).toBe(3);
  expect(db.productReviews.count).toHaveBeenCalledWith({
    where: { productsId: "p1", ...PUBLIC_REVIEW_WHERE },
  });

  // The stored average is over that same set: one review, 5.0.
  const average = await recalculateProductRating(db, "p1");
  expect(average).toBe(5);
  expect(db.products.updateMany).toHaveBeenCalledWith({
    where: { id: "p1" },
    data: { ratings: 5 },
  });
});

it("is not capped at one page of reviews", async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ userId: `u${i}`, rating: 4 }));
  db.productReviews.findMany.mockResolvedValue(many);
  db.orders.findMany.mockResolvedValue(many.map((r) => ({ userId: r.userId })));
  const res = makeRes();
  await getProductDetails({ params: { slug: "lamp" } } as any, res, jest.fn());
  expect(res.json.mock.calls[0][0].product.ratingsCount).toBe(25);
});
