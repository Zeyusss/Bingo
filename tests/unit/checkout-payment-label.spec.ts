// Row 2247, the buyer-facing half: the wa.me message names how the order is paid, and it read
// the stored label with an equality. The tree already knows the label varies - a row from an
// older build or a hand edit can say `COD` or `Cash-on-Delivery` (packages/utils/payment-method.ts
// :1-11) - so an order the provider path correctly treats as cash was described to the buyer as
// "Paid by card" in the message they open the order with.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findUnique: jest.fn() } },
}));
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
// The checkout module reaches the order service's shared module, which builds a Stripe client at
// load: same doubles the refund-event spec uses, so this case tests the message and not the SDK.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() }, charges: { retrieve: jest.fn() }, refunds: { list: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));
jest.mock("../../apps/order-service/src/controllers/order/payment", () => ({
  sendSessionGone: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { getOrderWhatsAppLink } from "../../apps/order-service/src/controllers/order/checkout";

const db = prisma as any;

const ORDER_ID = "6a5c3634b0000000000000ff";

const orderWith = (paymentMethod: string) => ({
  id: ORDER_ID,
  userId: "u1",
  total: 250,
  paymentMethod,
  items: [{ productId: "p1", quantity: 1 }],
  shop: { id: "s1", name: "Shop", sellerId: "seller-1", sellers: { phone_number: "+201000000000" } },
  shippingAddressSnapshot: null,
});

const run = async (paymentMethod: string) => {
  db.orders.findUnique.mockResolvedValue(orderWith(paymentMethod));
  db.products = db.products ?? {};
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  const next = jest.fn();
  await getOrderWhatsAppLink(
    {
      params: { orderId: ORDER_ID },
      role: "user",
      user: { id: "u1" },
      seller: undefined,
    } as any,
    res,
    next,
  );
  expect(next).not.toHaveBeenCalled();
  const url = String(res.json.mock.calls[0][0]?.url ?? "");
  return decodeURIComponent(url);
};

beforeEach(() => {
  jest.clearAllMocks();
  // The item titles come from a second read; an empty map leaves the line as "Item".
  db.products = { findMany: jest.fn().mockResolvedValue([]) };
});

describe("the order message names the payment the way the provider path reads it", () => {
  it("calls a COD-labelled order cash, not paid by card", async () => {
    const text = await run("COD");
    expect(text).toMatch(/Cash on delivery/);
    expect(text).not.toMatch(/Paid by card/);
  });

  it("calls a Cash-on-Delivery-labelled order cash", async () => {
    const text = await run("Cash-on-Delivery");
    expect(text).toMatch(/Cash on delivery/);
    expect(text).not.toMatch(/Paid by card/);
  });

  it("still calls the canonical label cash", async () => {
    const text = await run("Cash on Delivery");
    expect(text).toMatch(/Cash on delivery/);
  });

  it("still calls a card order paid by card", async () => {
    const text = await run("Stripe");
    expect(text).toMatch(/Paid by card/);
    expect(text).not.toMatch(/Cash on delivery/);
  });
});
