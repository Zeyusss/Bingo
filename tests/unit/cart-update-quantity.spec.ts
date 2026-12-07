// Cart update refuses 0 and negative quantities the way add does. It used to
// answer 200 "Item removed" and delete the line, so a typo emptied the cart.
const deleteMany = jest.fn();
const findMany = jest.fn();
const updateMany = jest.fn();
const findUnique = jest.fn();
const aggregate = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { cart_items: { deleteMany, findMany, updateMany, aggregate }, products: { findUnique } },
}));
import { removeFromCart, updateCartItemQuantity } from "../../apps/product-service/src/controllers/cart";

const PID = "a".repeat(24);
const call = async (quantity: unknown, variantKey?: unknown) => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await updateCartItemQuantity({ user: { id: "u1" }, body: { productId: PID, quantity, variantKey } } as any, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  findUnique.mockResolvedValue({ id: PID, stock: 20 });
  updateMany.mockResolvedValue({ count: 1 });
  // The remove path reads the line before the prune, so it can tell a click the
  // prune ate from a click on a line that was never there.
  findMany.mockResolvedValue([{ id: "line1" }]);
  aggregate.mockResolvedValue({ _sum: { quantity: null } });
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
  expect(updateMany).toHaveBeenCalledWith({ where: { userId: "u1", productId: PID, variantKey: "" }, data: { quantity: 5 } });
  expect(res.status).not.toHaveBeenCalledWith(400);
});

it("updates only the line named by its variant key", async () => {
  await call(4, "size=L");
  expect(updateMany).toHaveBeenCalledWith({
    where: { userId: "u1", productId: PID, variantKey: "size=L" },
    data: { quantity: 4 },
  });
});

it("leaves room in the stock pool for the product's other lines", async () => {
  aggregate.mockResolvedValue({ _sum: { quantity: 18 } });
  const res = await call(5, "size=L");
  expect(res.status).toHaveBeenCalledWith(400);
  expect(updateMany).not.toHaveBeenCalled();
});

it("refuses a variant key that is not text", async () => {
  const res = await call(2, 7);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(updateMany).not.toHaveBeenCalled();
});

describe("removeFromCart", () => {
  const remove = async (query: Record<string, unknown>) => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    await removeFromCart({ user: { id: "u1" }, params: { productId: PID }, query } as any, res);
    return res;
  };

  it("removes one line when a variant key is given", async () => {
    await remove({ variantKey: "size=M" });
    expect(deleteMany).toHaveBeenCalledWith({ where: { userId: "u1", productId: PID, variantKey: "size=M" } });
  });

  it("removes the line with no options when the key is empty", async () => {
    await remove({ variantKey: "" });
    expect(deleteMany).toHaveBeenCalledWith({ where: { userId: "u1", productId: PID, variantKey: "" } });
  });

  it("removes every line of the product when no key is given", async () => {
    await remove({});
    expect(deleteMany).toHaveBeenCalledWith({ where: { userId: "u1", productId: PID } });
  });
});
