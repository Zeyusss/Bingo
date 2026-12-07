// The cart's coupon check reads the buyer's live session so it does not count the
// claim that checkout is already holding against them. That read is a browse-path
// dependency: when Redis will not answer, the check still owes the buyer an
// answer, and the answer without the exclusion can only refuse a code they are
// already mid-checkout with - which the checkout itself decides correctly.
const redisGet = jest.fn();
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => redisGet(...a), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

const resolveCartFromDb = jest.fn();
const revalidateSessionTotal = jest.fn();
jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => ({
  resolveCartFromDb: (...a: any[]) => resolveCartFromDb(...a),
  revalidateSessionTotal: (...a: any[]) => revalidateSessionTotal(...a),
  PriceChangedError: class PriceChangedError extends Error {},
}));

const resolveCouponFromDb = jest.fn();
jest.mock("../../apps/order-service/src/utils/resolve-coupon", () => ({
  resolveCouponFromDb: (...a: any[]) => resolveCouponFromDb(...a),
}));
jest.mock("../../apps/order-service/src/utils/coupon-claim", () => ({
  releaseCouponClaim: jest.fn(),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  completeOrders: jest.fn(),
  CouponCapReachedError: class CouponCapReachedError extends Error {},
  OutOfStockError: class OutOfStockError extends Error {},
}));
jest.mock("../../apps/order-service/src/controllers/order/payment", () => ({
  sendSessionGone: jest.fn(),
}));

import { verifyCouponCode } from "../../apps/order-service/src/controllers/order/checkout";

const validated = {
  code: "SAVE10",
  discount: 10,
  discountAmount: 10,
  discountType: "percentage",
  discountedProductId: "p1",
  discountedProductIds: ["p1"],
  discountPercent: 10,
};

const call = async () => {
  const res: any = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await verifyCouponCode(
    { body: { couponCode: "SAVE10", cart: [{ id: "p1", quantity: 1 }] }, user: { id: "user-1" } },
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  resolveCartFromDb.mockResolvedValue({ cart: [] });
  resolveCouponFromDb.mockResolvedValue(validated);
});

it("answers the coupon check when the session pointer cannot be read", async () => {
  const logged = jest.spyOn(console, "error").mockImplementation(() => {});
  redisGet.mockRejectedValue(new Error("redis unreachable"));

  const { res, next } = await call();

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ valid: true }));
  // No exclusion, not a failed check.
  expect(resolveCouponFromDb).toHaveBeenCalledWith("SAVE10", [], "user-1", { ownSessions: [] });
  // The log says what the check lost, not just that Redis was unreachable.
  const message = String(logged.mock.calls[0]?.[0] ?? "");
  expect(message).toContain("without the buyer's own session excluded");
  expect(message).toContain("session pointer");
  logged.mockRestore();
});

it("passes the buyer's live session so the cart does not count it against them", async () => {
  redisGet.mockResolvedValue("s1");

  const { res } = await call();

  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ valid: true }));
  expect(resolveCouponFromDb).toHaveBeenCalledWith("SAVE10", [], "user-1", { ownSessions: ["s1"] });
});
