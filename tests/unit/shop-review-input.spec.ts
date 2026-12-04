// Shop review text: a non-blank string of at most 2000 characters; bad input never reaches the database.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { shops: { findUnique: jest.fn() } } }));
import prisma from "@packages/libs/prisma";
import { createShopReview } from "../../apps/seller-service/src/controllers/seller/reviews";

const sid = "64b7f0f0f0f0f0f0f0f0f0f0";
const call = async (reviews: any) => {
  const next = jest.fn();
  await (createShopReview as any)({ body: { shopId: sid, rating: 5, reviews }, user: { id: "u1", email: "a@b.c" } }, {}, next);
  return next.mock.calls[0]?.[0];
};

it("refuses an object, a blank string and an over-long review", async () => {
  expect((await call({ $ne: "" }))?.message).toMatch(/required/i);
  expect((await call("   "))?.message).toMatch(/required/i);
  expect((await call("x".repeat(2001)))?.message).toMatch(/too long/i);
  expect((prisma as any).shops.findUnique).not.toHaveBeenCalled();
});

it("says a rating of 0 or 6 is out of range instead of calling it missing", async () => {
  const rate = async (rating: any) => {
    const next = jest.fn();
    await (createShopReview as any)({ body: { shopId: sid, rating, reviews: "ok" }, user: { id: "u1", email: "a@b.c" } }, {}, next);
    return next.mock.calls[0]?.[0]?.message;
  };
  expect(await rate(0)).toBe("Rating must be a number between 1 and 5.");
  expect(await rate("0")).toBe("Rating must be a number between 1 and 5.");
  expect(await rate(6)).toBe("Rating must be a number between 1 and 5.");
  expect(await rate(undefined)).toMatch(/required/i);
});
