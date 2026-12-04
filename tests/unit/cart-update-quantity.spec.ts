// Cart update refuses 0 and negative quantities the way add does. It used to
// answer 200 "Item removed" and delete the line, so a typo emptied the cart.
const deleteMany = jest.fn();
const updateMany = jest.fn();
const findUnique = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { cart_items: { deleteMany, updateMany }, products: { findUnique } },
}));
import { updateCartItemQuantity } from "../../apps/product-service/src/controllers/cart";

const PID = "a".repeat(24);
const call = async (quantity: unknown) => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await updateCartItemQuantity({ user: { id: "u1" }, body: { productId: PID, quantity } } as any, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  findUnique.mockResolvedValue({ id: PID, stock: 20 });
  updateMany.mockResolvedValue({ count: 1 });
});

it.each([0, -3, "0", "-1"])("refuses quantity %p with 400 and leaves the cart alone", async (q) => {
  const res = await call(q);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.json.mock.calls[0][0].success).toBe(false);
  expect(deleteMany).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
});

it("reports a quantity above the cap as too large", async () => {
  const res = await call(5000);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.json.mock.calls[0][0].message).toBe("Quantity cannot be more than 1000");
});

it("still updates a good quantity", async () => {
  const res = await call(5);
  expect(updateMany).toHaveBeenCalledWith({ where: { userId: "u1", productId: PID }, data: { quantity: 5 } });
  expect(res.status).not.toHaveBeenCalledWith(400);
});
