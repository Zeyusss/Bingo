// Review text must be a non-empty string of at most 2000 characters; bad input never reaches the database.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { products: { findUnique: jest.fn() } } }));
jest.mock("../../apps/product-service/src/utils/ratings/recalculateProductRating", () => ({ recalculateProductRating: jest.fn() }));

import prisma from "@packages/libs/prisma";
import { createProductReview } from "../../apps/product-service/src/controllers/product/reviews";

const pid = "64b7f0f0f0f0f0f0f0f0f0f0";
const call = async (reviews: any) => {
  const next = jest.fn();
  await createProductReview({ body: { productId: pid, rating: 5, reviews }, user: { id: "u1", email: "a@b.c" } } as any, {} as any, next);
  return next.mock.calls[0]?.[0];
};

it("refuses an object, a blank string and an over-long review", async () => {
  expect((await call({ $ne: "" }))?.message).toMatch(/required/i);
  expect((await call("   "))?.message).toMatch(/required/i);
  expect((await call("x".repeat(2001)))?.message).toMatch(/too long/i);
  expect((prisma as any).products.findUnique).not.toHaveBeenCalled();
});
