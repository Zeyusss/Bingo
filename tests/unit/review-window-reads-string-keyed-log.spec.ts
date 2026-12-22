// The review window's log read is the both-types one, because a typed read is blind to half the rows.
//
// `order_events.orderId` is declared `@db.ObjectId` and live orders hold their log under that type
// and under a plain string. A typed `findMany({ where: { orderId: { in: [...] } } })` compares
// against the ObjectId half only and answers as if that were the whole history - nothing throws, the
// read just returns fewer rows. This controller was the only reader in the tree that did it, so an
// order whose delivered event was written as a string had its window computed without it: a review
// accepted long after delivery, or refused while it was still owed.
//
// The double below is the shape of that data: `aggregateRaw` answers the row the way the database
// stores it (a string-keyed event), and `findMany` answers empty - which is what the typed read saw.
// The assertion is the window itself, so putting the typed read back reds this case.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    productReviews: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), create: jest.fn() },
    order_items: { findMany: jest.fn() },
    order_events: { aggregateRaw: jest.fn(), findMany: jest.fn() },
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
import { getUserProductReview } from "../../apps/product-service/src/controllers/product/reviews";

const db = prisma as any;
const PRODUCT = "64b7f0f0f0f0f0f0f0f0f0f0";
const ORDER = "64b7f0f0f0f0f0f0f0f0f0f1";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.productReviews.findFirst.mockResolvedValue(null);
  db.order_items.findMany.mockResolvedValue([
    { order: { id: ORDER, deliveredAt: null, deliveryConfirmedAt: null } },
  ]);
  // The typed read's answer: the ObjectId half only, and this order's event is not in it.
  db.order_events.findMany.mockResolvedValue([]);
  // The raw read's answer: the same event, stored under the plain string.
  db.order_events.aggregateRaw.mockResolvedValue([
    { _id: "event-1", orderId: ORDER, seq: 3, kind: "delivered", at: { $date: "2026-12-01T10:00:00.000Z" } },
  ]);
});

describe("the review window's log read", () => {
  it("reads the delivered event a typed query cannot see, and opens the window from it", async () => {
    const res = makeRes();

    await getUserProductReview({ user: { id: "buyer-1" }, params: { id: PRODUCT } } as any, res as any, jest.fn());

    const body = res.json.mock.calls[0][0];
    expect(body.reviewWindow.open).toBe(true);
    // The window closes REVIEW_WINDOW_DAYS after the delivered instant the log gave, which is the
    // proof the instant came from the log rather than from a column that is absent here.
    expect(new Date(body.reviewWindow.closesAt).toISOString()).toBe("2027-03-11T10:00:00.000Z");
    // The typed read is still on the double and still answers empty: the window did not come from it.
    expect(db.order_events.findMany).not.toHaveBeenCalled();
    expect(db.order_events.aggregateRaw).toHaveBeenCalled();
  });
});
