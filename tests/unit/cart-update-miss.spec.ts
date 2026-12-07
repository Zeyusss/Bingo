// A quantity change asks the server to change a line that is in the cart. When
// the write matches no line - a stale variantKey, or a line the prune just
// removed because its product died - this handler used to answer "Cart item
// updated successfully", so the buyer's cart showed a quantity the server never
// stored, and the next load put the old one back. The count is now read, and a
// miss is refused with a sentence that says nothing was changed.
//
// The read above the write is not a guard: the aggregate sums the buyer's
// OTHER variant lines and the product read proves the product, not this line.
const productFindUnique = jest.fn();
const cartUpdateMany = jest.fn();
const cartAggregate = jest.fn();
const cartFindMany = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findUnique: productFindUnique },
    cart_items: {
      updateMany: cartUpdateMany,
      aggregate: cartAggregate,
      findMany: cartFindMany,
    },
  },
}));

import { updateCartItemQuantity } from "../../apps/product-service/src/controllers/cart";

const PID = "507f1f77bcf86cd799439011";
const product = { id: PID, stock: 10, status: "Active", isDeleted: false, sizes: [], colors: [] };

const res = () => {
  const r: any = { statusCode: 200, body: null };
  r.status = (code: number) => { r.statusCode = code; return r; };
  r.json = (body: any) => { r.body = body; return r; };
  return r;
};

const req = (body: any = {}) =>
  ({ user: { id: "u1" }, body: { productId: PID, quantity: 4, ...body } } as any);

beforeEach(() => {
  productFindUnique.mockReset().mockResolvedValue(product);
  cartUpdateMany.mockReset();
  cartAggregate.mockReset().mockResolvedValue({ _sum: { quantity: null } });
  // The prune that runs before the write: this buyer's cart holds one live line.
  cartFindMany.mockReset().mockResolvedValue([{ id: "c1", productId: PID }]);
});

it("refuses a quantity change that matched no line, and says nothing changed", async () => {
  cartUpdateMany.mockResolvedValue({ count: 0 });
  const r = res();
  await updateCartItemQuantity(req({ quantity: 2, variantKey: "" }), r);

  // 400 with a code rather than a 404: 404 in this file already means "Product
  // not found", and the remove path answers the same code string (row 626).
  expect(r.statusCode).toBe(400);
  expect(r.body.success).toBe(false);
  expect(r.body.code).toBe("CART_LINE_NOT_FOUND");
  expect(r.body.message).toBe(
    "That line is not in your cart, so nothing was changed",
  );
});

it("answers the count it actually changed when the line was there", async () => {
  cartUpdateMany.mockResolvedValue({ count: 1 });
  const r = res();
  await updateCartItemQuantity(req({ quantity: 2, variantKey: "" }), r);

  expect(r.statusCode).toBe(200);
  expect(r.body.success).toBe(true);
  expect(r.body.message).toBe("Cart item updated successfully");
  expect(r.body.updated).toBe(1);
});
