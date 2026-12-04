// Two adds for the same product can arrive together (a double-click, two tabs).
// The add must be one conditional increment, and a create that loses the race
// must join the line instead of failing on the unique (userId, productId).
const productFindUnique = jest.fn();
const cartFindUnique = jest.fn();
const cartUpdateMany = jest.fn();
const cartCreate = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findUnique: productFindUnique },
    cart_items: {
      findUnique: cartFindUnique,
      updateMany: cartUpdateMany,
      create: cartCreate,
    },
  },
}));

import { addToCart } from "../../apps/product-service/src/controllers/cart";

const PID = "507f1f77bcf86cd799439011";
const product = { id: PID, stock: 10, status: "Active", isDeleted: false };
const line = { id: "c1", quantity: 3, product: { id: PID } };

const res = () => {
  const r: any = { statusCode: 200, body: null };
  r.status = (code: number) => { r.statusCode = code; return r; };
  r.json = (body: any) => { r.body = body; return r; };
  return r;
};
const req = (quantity: unknown = 1) =>
  ({ user: { id: "u1" }, body: { productId: PID, quantity } } as any);

beforeEach(() => {
  productFindUnique.mockReset().mockResolvedValue(product);
  cartFindUnique.mockReset();
  cartUpdateMany.mockReset();
  cartCreate.mockReset();
});

it("increments an existing line without reading its quantity first", async () => {
  cartUpdateMany.mockResolvedValue({ count: 1 });
  cartFindUnique.mockResolvedValue(line);
  const r = res();
  await addToCart(req(2), r);
  expect(cartUpdateMany).toHaveBeenCalledWith({
    where: { userId: "u1", productId: PID, quantity: { lte: 8 } },
    data: { quantity: { increment: 2 } },
  });
  expect(cartCreate).not.toHaveBeenCalled();
  expect(r.body.message).toBe("Cart updated successfully");
});

it("joins the line when another request created it first", async () => {
  // No line yet, so the guarded increment does nothing.
  cartUpdateMany.mockResolvedValueOnce({ count: 0 });
  // The create loses the race on the unique key.
  cartCreate.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
  cartFindUnique
    .mockResolvedValueOnce(null)  // the existence check
    .mockResolvedValue(line);     // the read after the retry
  // The retry's increment succeeds.
  cartUpdateMany.mockResolvedValueOnce({ count: 1 });
  const r = res();
  await addToCart(req(1), r);
  expect(cartCreate).toHaveBeenCalled();
  expect(r.statusCode).toBe(200);
  expect(r.body.cartItem).toEqual(line);
});

it("refuses an increment that would pass the stock cap", async () => {
  cartUpdateMany.mockResolvedValue({ count: 0 });
  cartFindUnique.mockResolvedValue({ id: "c1" });
  const r = res();
  await addToCart(req(9), r);
  expect(r.statusCode).toBe(400);
  expect(r.body.message).toBe("Only 10 items available in stock");
});

it("creates the line when it does not exist yet", async () => {
  cartUpdateMany.mockResolvedValue({ count: 0 });
  cartFindUnique.mockResolvedValueOnce(null);
  cartCreate.mockResolvedValue(line);
  const r = res();
  await addToCart(req(2), r);
  expect(r.body.message).toBe("Item added to cart successfully");
});
