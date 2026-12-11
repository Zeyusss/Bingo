// Deleting another seller's discount code is a 403, like every other
// cross-seller refusal, not a 400 validation error.
const findUnique = jest.fn();
const del = jest.fn();
// The route counts what the delete orphans before it removes the row, so the mock
// carries the three counts. Zero here: this spec is about who may delete, not
// about what the delete leaves behind.
const countRedemptions = jest.fn().mockResolvedValue(0);
const countAllowances = jest.fn().mockResolvedValue(0);
const countClaims = jest.fn().mockResolvedValue(0);
// The fourth count the gate reads: orders still carrying the code's text. Zero
// here for the same reason as the other three - this spec is about who may delete.
const countOrders = jest.fn().mockResolvedValue(0);
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    discount_codes: { findUnique, delete: del },
    coupon_redemptions: { count: countRedemptions },
    coupon_user_usage: { count: countAllowances },
    coupon_claims: { count: countClaims },
    orders: { count: countOrders },
  },
}));
import { deleteDiscountCode } from "../../apps/product-service/src/controllers/product/discounts";

const id = "64b7f0f0f0f0f0f0f0f0f0f0";
const run = async () => {
  const next = jest.fn();
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await deleteDiscountCode({ params: { id }, seller: { id: "seller-A" } } as any, res, next);
  return { next, res };
};

beforeEach(() => jest.clearAllMocks());

it("refuses another seller's code with 403 and keeps it", async () => {
  findUnique.mockResolvedValue({ id, sellerId: "seller-B" });
  const { next } = await run();
  expect(next.mock.calls[0][0].statusCode).toBe(403);
  expect(del).not.toHaveBeenCalled();
});

it("deletes the seller's own code", async () => {
  findUnique.mockResolvedValue({ id, sellerId: "seller-A" });
  del.mockResolvedValue({});
  const { res } = await run();
  expect(del).toHaveBeenCalledWith({ where: { id } });
  expect(res.status).toHaveBeenCalledWith(200);
});
