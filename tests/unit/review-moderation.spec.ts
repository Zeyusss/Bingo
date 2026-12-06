// A seller can report a review; an admin decides. A report never hides the
// review by itself, so a seller cannot bury criticism by reporting it.
const db: any = {
  productReviews: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
  shopReviws: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
  reviewReports: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  shops: { findFirst: jest.fn(), updateMany: jest.fn() },
  products: { updateMany: jest.fn() },
  orders: { findMany: jest.fn() },
  users: { findMany: jest.fn() },
  notifications: { create: jest.fn() },
};

const audit = jest.fn();

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: (...args: any[]) => audit(...args),
}));

import { reportReview } from "../../apps/seller-service/src/controllers/seller/review-moderation";
import {
  hideReview,
  deleteReviewAsAdmin,
  getReportedReviews,
} from "../../apps/admin-service/src/controllers/admin/reviews";
import { PUBLIC_REVIEW_WHERE, reviewIsPublic } from "@packages/libs/reviews/moderation";

const reviewId = "64b7f0f0f0f0f0f0f0f0f0f0";
const shopId = "64b7f0f0f0f0f0f0f0f0f0f1";

const makeRes = () => {
  const res: any = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findMany.mockResolvedValue([]);
  db.orders.findMany.mockResolvedValue([]);
  db.productReviews.findMany.mockResolvedValue([]);
  db.shopReviws.findMany.mockResolvedValue([]);
});

it("a report needs a reason", async () => {
  const next = jest.fn();
  await reportReview(
    { body: { reviewId, reviewType: "product", reason: "  " }, seller: { id: "s1" } } as any,
    makeRes(),
    next,
  );
  expect(next.mock.calls[0][0].message).toMatch(/reason/i);
  expect(db.reviewReports.create).not.toHaveBeenCalled();
});

it("a seller can only report a review on their own shop", async () => {
  db.productReviews.findUnique.mockResolvedValue({ id: reviewId, products: { shopId } });
  db.shops.findFirst.mockResolvedValue(null);
  const next = jest.fn();

  await reportReview(
    { body: { reviewId, reviewType: "product", reason: "Spam" }, seller: { id: "other-seller" } } as any,
    makeRes(),
    next,
  );

  expect(db.shops.findFirst.mock.calls[0][0].where).toEqual({ id: shopId, sellerId: "other-seller" });
  expect(next.mock.calls[0][0].message).toMatch(/your own shop/i);
  expect(db.reviewReports.create).not.toHaveBeenCalled();
});

it("reporting records the reason and leaves the review public and counted", async () => {
  db.productReviews.findUnique.mockResolvedValue({ id: reviewId, products: { shopId } });
  db.shops.findFirst.mockResolvedValue({ id: shopId });
  db.reviewReports.findFirst.mockResolvedValue(null);
  db.reviewReports.create.mockResolvedValue({ id: "r1" });
  const res = makeRes();

  await reportReview(
    { body: { reviewId, reviewType: "product", reason: "Abusive language" }, seller: { id: "s1" } } as any,
    res,
    jest.fn(),
  );

  expect(db.reviewReports.create).toHaveBeenCalledWith({
    data: {
      reviewId,
      reviewType: "product",
      shopId,
      sellerId: "s1",
      reason: "Abusive language",
    },
  });
  // nothing hid the review and no rating was touched
  expect(db.productReviews.update).not.toHaveBeenCalled();
  expect(db.products.updateMany).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
  expect(reviewIsPublic({ hidden: false })).toBe(true);
  expect(reviewIsPublic({})).toBe(true);
  expect(PUBLIC_REVIEW_WHERE).toEqual({ OR: [{ hidden: { not: true } }, { hidden: { isSet: false } }] });
});

it("does not queue the same review twice", async () => {
  db.productReviews.findUnique.mockResolvedValue({ id: reviewId, products: { shopId } });
  db.shops.findFirst.mockResolvedValue({ id: shopId });
  db.reviewReports.findFirst.mockResolvedValue({ id: "existing" });
  const res = makeRes();

  await reportReview(
    { body: { reviewId, reviewType: "product", reason: "Spam" }, seller: { id: "s1" } } as any,
    res,
    jest.fn(),
  );

  expect(db.reviewReports.create).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
});

it("an admin hide takes the review out of the list and the rating, and is audited", async () => {
  db.productReviews.findUnique.mockResolvedValue({
    id: reviewId,
    rating: 1,
    reviews: "awful",
    productsId: "p1",
    products: { title: "Lamp", shopId },
  });
  db.productReviews.update.mockResolvedValue({});
  const res = makeRes();

  await hideReview(
    {
      body: { reviewId, reviewType: "product", reason: "Personal attack" },
      admin: { id: "admin-1" },
    } as any,
    res,
    jest.fn(),
  );

  expect(db.productReviews.update).toHaveBeenCalledWith({
    where: { id: reviewId },
    data: {
      hidden: true,
      hiddenAt: expect.any(Date),
      hiddenReason: "Personal attack",
    },
  });
  // the report that pointed at it is closed as "hidden"
  expect(db.reviewReports.updateMany).toHaveBeenCalledWith({
    where: { reviewId, reviewType: "product", AND: [{ OR: [{ resolvedAt: null }, { resolvedAt: { isSet: false } }] }] },
    data: { resolvedAt: expect.any(Date), resolvedAction: "hidden" },
  });
  // the rating is recomputed without it
  expect(db.productReviews.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { productsId: "p1", ...{ OR: [{ hidden: { not: true } }, { hidden: { isSet: false } }] } } }),
  );
  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    "review.hide",
    expect.objectContaining({ type: "review", id: reviewId }),
    expect.objectContaining({ reason: "Personal attack", reviewType: "product" }),
  );
});

it("an admin delete needs a reason and records the text it removed", async () => {
  db.shopReviws.findUnique.mockResolvedValue({
    id: reviewId,
    rating: 2,
    reviews: "rude seller",
    shopsId: shopId,
    shops: { name: "Lamp Shop" },
  });
  const next = jest.fn();

  await deleteReviewAsAdmin(
    { body: { reviewId, reviewType: "shop" }, admin: { id: "admin-1" } } as any,
    makeRes(),
    next,
  );
  expect(next.mock.calls[0][0].message).toMatch(/reason/i);
  expect(db.shopReviws.delete).not.toHaveBeenCalled();

  await deleteReviewAsAdmin(
    { body: { reviewId, reviewType: "shop", reason: "Doxxing" }, admin: { id: "admin-1" } } as any,
    makeRes(),
    jest.fn(),
  );

  expect(db.shopReviws.delete).toHaveBeenCalledWith({ where: { id: reviewId } });
  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    "review.delete",
    expect.anything(),
    expect.objectContaining({ text: "rude seller", reason: "Doxxing" }),
  );
});

it("the admin queue carries the review and the seller's reason", async () => {
  db.reviewReports.findMany.mockResolvedValue([
    { id: "r1", reviewId, reviewType: "product", reason: "Spam", createdAt: new Date() },
  ]);
  db.reviewReports.count.mockResolvedValue(1);
  db.productReviews.findMany.mockResolvedValue([
    { id: reviewId, rating: 1, reviews: "buy my thing", user: { id: "u1", name: "U" } },
  ]);
  const res = makeRes();

  await getReportedReviews({ query: {} } as any, res, jest.fn());

  const body = res.json.mock.calls[0][0];
  expect(body.data[0].review.reviews).toBe("buy my thing");
  expect(body.data[0].reason).toBe("Spam");
  expect(body.meta.total).toBe(1);
});
