// A remove that matched no line answered "Item removed from cart successfully".
// The buyer's line had not gone anywhere - a stale variantKey, a product already
// pruned from the cart, a second click on a line the first click removed - and it
// came straight back on the next cart load, so the only thing the success message
// bought was a buyer who stopped looking. The delete's count is the one fact that
// tells a removal from a miss, and it was thrown away.
const cartDeleteMany = jest.fn();
const cartFindMany = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    cart_items: { deleteMany: cartDeleteMany, findMany: cartFindMany },
  },
}));

import { removeFromCart } from "../../apps/product-service/src/controllers/cart";

const PID = "507f1f77bcf86cd799439011";

const res = () => {
  const r: any = { statusCode: 200, body: null };
  r.status = (code: number) => { r.statusCode = code; return r; };
  r.json = (body: any) => { r.body = body; return r; };
  return r;
};
const req = (query: Record<string, unknown> = {}) =>
  ({ user: { id: "u1" }, params: { productId: PID }, query } as any);

beforeEach(() => {
  cartDeleteMany.mockReset();
  cartFindMany.mockReset().mockResolvedValue([]);
});

it("says the line was not there instead of claiming it was removed", async () => {
  cartDeleteMany.mockResolvedValue({ count: 0 });
  const r = res();
  await removeFromCart(req(), r);

  expect(r.statusCode).toBe(400);
  expect(r.body?.success).toBe(false);
  expect(r.body?.code).toBe("CART_LINE_NOT_FOUND");
  expect(String(r.body?.message ?? "")).not.toMatch(/successfully/i);
  // "line", not "item": the product can still be in the cart under another
  // variant key while this line is not, so the sentence has to be about the
  // line the request named.
  expect(String(r.body?.message ?? "")).toMatch(/that line is not in your cart/i);
});

it("still claims success when a line really was removed", async () => {
  cartDeleteMany.mockResolvedValue({ count: 1 });
  const r = res();
  await removeFromCart(req(), r);

  expect(r.statusCode).toBe(200);
  expect(r.body).toEqual({ success: true, message: "Item removed from cart successfully" });
});

it("refuses a variant line that is already gone, and keeps the key in the selector", async () => {
  cartDeleteMany.mockResolvedValue({ count: 0 });
  const r = res();
  await removeFromCart(req({ variantKey: "M" }), r);

  expect(r.statusCode).toBe(400);
  expect(r.body?.success).toBe(false);
  expect(r.body?.code).toBe("CART_LINE_NOT_FOUND");
  const where = cartDeleteMany.mock.calls[0][0].where;
  expect(where.userId).toBe("u1");
  expect(where.productId).toBe(PID);
  expect(typeof where.variantKey).toBe("string");
});

it("answers success when the prune was what took the line the buyer clicked", async () => {
  // The prune runs before the delete and removes lines whose product is gone, so
  // when it is what took the clicked line this delete is guaranteed to miss. The
  // click was right when it arrived: telling that buyer the item was not in their
  // cart is the refusal the count was added to stop, applied to the wrong case.
  cartFindMany.mockResolvedValue([{ id: "line1" }]);
  cartDeleteMany.mockResolvedValue({ count: 0 });
  const r = res();

  await removeFromCart(req(), r);

  expect(r.statusCode).toBe(200);
  expect(r.body?.success).toBe(true);
  expect(r.body?.code).toBeUndefined();
  expect(String(r.body?.message ?? "")).toMatch(/removed/i);
});

it("keeps the selector exactly as it was when no key is given", async () => {
  cartDeleteMany.mockResolvedValue({ count: 2 });
  const r = res();
  await removeFromCart(req(), r);

  expect(cartDeleteMany).toHaveBeenCalledWith({ where: { userId: "u1", productId: PID } });
  expect(r.statusCode).toBe(200);
});
