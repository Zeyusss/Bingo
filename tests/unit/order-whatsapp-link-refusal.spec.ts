// The WhatsApp link is the buyer's way to message the shop and the shop's way to
// message the buyer. Its route sits behind `isAuthenticated` alone, so every kind of
// account arrives at the handler, and the chain inside it has to name the right reason
// for each. A kind we can see may not be told its kind is unknown.
const mockOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  userId: "buyer-1",
  items: [],
  shop: {
    id: "shop-1",
    name: "Shop",
    sellerId: "seller-1",
    sellers: { phone_number: "01000000000" },
  },
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(async () => mockOrder) },
    products: { findMany: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => ({
  revalidateSessionTotal: jest.fn(),
  resolveCartFromDb: jest.fn(),
  PriceChangedError: class PriceChangedError extends Error {},
  PersonalizationRequiredAtConfirmError: class PersonalizationRequiredAtConfirmError extends Error {},
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  completeOrders: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));
jest.mock("../../apps/order-service/src/controllers/order/payment", () => ({
  sendSessionGone: jest.fn(),
}));

import { getOrderWhatsAppLink } from "../../apps/order-service/src/controllers/order/checkout";
import { MONEY_REFUSALS } from "../../apps/order-service/src/utils/money-refusal-copy";

const ask = async (req: any) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await getOrderWhatsAppLink({ params: { orderId: mockOrder.id }, ...req }, res, next);
  return { res, next };
};

describe("who the order's WhatsApp link is refused to, and why", () => {
  it("tells a seller of another shop whose order it is", async () => {
    const { res } = await ask({ role: "seller", seller: { id: "seller-2" } });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: MONEY_REFUSALS.orderNotFromThisShopRead });
  });

  it("tells a buyer of another account to sign in with the one that placed it", async () => {
    const { res } = await ask({ role: "user", user: { id: "buyer-2" } });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: MONEY_REFUSALS.orderOtherAccountRead });
  });

  it("tells an operator the link is not theirs, rather than that its kind is unknown", async () => {
    // The route admits any signed-in account, so this arm is reachable. The operator's kind is
    // known; the reason is that the link belongs to the two parties on the order.
    const { res } = await ask({ role: "admin", user: { id: "admin-1", role: "admin" } });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: MONEY_REFUSALS.orderLinkNotForOperator });
  });

  it("keeps the unknown-kind sentence for a kind it cannot see", async () => {
    const { res } = await ask({ role: "guest", user: { id: "who-1" } });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: MONEY_REFUSALS.accountKindUnknownRead });
  });

  it("still hands the seller of the order its link", async () => {
    // The arms above must not have widened the refusal: the shop that sold it still gets a link.
    const { res, next } = await ask({ role: "seller", seller: { id: "seller-1" } });

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
