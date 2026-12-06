// Orphaned reviews: a review list for a product that is gone, or deleted, is
// a 404 rather than a page of reviews for nothing.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findFirst: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    productReviews: { findMany: jest.fn(), count: jest.fn() },
  },
}));

jest.mock("@packages/error-handler", () => ({
  AuthError: class AuthError extends Error {},
  ValidationError: class ValidationError extends Error {},
}));

jest.mock("../../apps/product-service/src/utils/ratings/recalculateProductRating", () => ({
  recalculateProductRating: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { getProductReviews } from "../../apps/product-service/src/controllers/product/reviews";

const db = prisma as any;
const productId = "64b7f0f0f0f0f0f0f0f0f0f0";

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
  db.productReviews.findMany.mockResolvedValue([]);
  db.productReviews.count.mockResolvedValue(0);
});

describe("getProductReviews", () => {
  it("answers 404 when the product does not exist or was deleted", async () => {
    db.products.findFirst.mockResolvedValue(null);
    const res = makeRes();

    await getProductReviews({ params: { id: productId }, query: {} } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(404);
    expect(db.productReviews.findMany).not.toHaveBeenCalled();
  });

  it("looks the product up excluding deleted ones, and only a live one in a shop the public can see", async () => {
    db.products.findFirst.mockResolvedValue({ id: productId });
    const res = makeRes();

    await getProductReviews({ params: { id: productId }, query: {} } as any, res, jest.fn());

    // Row 161: the lookup had neither the status nor the shop clause, so a
    // Draft product's reviews stayed readable by id.
    expect(db.products.findFirst).toHaveBeenCalledWith({
      where: {
        id: productId,
        status: "Active",
        shopId: { in: ["shop-1"] },
        AND: [{ OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }] }],
      },
      select: { id: true },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("answers 404 when no shop is visible, rather than reading reviews by id", async () => {
    db.sellers.findMany.mockResolvedValue([]);
    db.products.findFirst.mockResolvedValue(null);
    const res = makeRes();

    await getProductReviews({ params: { id: productId }, query: {} } as any, res, jest.fn());

    expect(db.products.findFirst.mock.calls[0][0].where.shopId).toEqual({ in: [] });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(db.productReviews.findMany).not.toHaveBeenCalled();
  });
});
