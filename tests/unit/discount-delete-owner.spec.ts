// Deleting another seller's discount code is a 403, like every other
// cross-seller refusal, not a 400 validation error.
const findUnique = jest.fn();
const del = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { discount_codes: { findUnique, delete: del } },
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
