// The admin's order detail now carries the shop's name, and only the admin's does.
//
// The page named the buyer and never named the shop, so an admin arriving from a queue row
// could see who paid and not whose order it was; the case panel's confirm sentence debits
// "the shop's balance" with no shop named anywhere on the screen. The field is read on the
// admin arm of the detail query and picked into the admin response, beside the buyer's, and
// it goes nowhere else: the buyer's and the seller's payloads are unchanged, and the seller
// is the shop.
//
// Two halves, because they fail separately: the select (what the query asks the database
// for) and the response (what the route hands back). A select with no pick leaves the page
// without a name, and a pick with no select leaves it with `undefined`.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The buyer's detail now reads the dispute row for the figure the bank took, which its page prints.
    // No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    order_cases: { findFirst: jest.fn().mockResolvedValue(null), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://u:p@localhost:5432/db";

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";
import { orderDetailSelect } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

// The shop row as it sits in the database: the response must carry only the
// two fields the admin detail asks for.
const shopRow = {
  id: "shop-1",
  name: "Cairo Bazaar",
  ownerId: "owner-1",
  balance: 12345,
  stripeAccountId: "acct_1",
  email: "shop@example.test",
  isDeleted: false,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (role: string) => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { params: { id: oid }, role, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
    res as any,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    shopId: "shop-1",
    status: "Paid",
    couponCode: null,
    shippingAddressId: null,
    shippingAddressSnapshot: null,
    items: [],
    shop: shopRow,
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "buyer@example.test" });
});

describe("what the query asks for", () => {
  it("asks for the shop on the admin's detail read", () => {
    const admin = orderDetailSelect("admin") as Record<string, any>;
    expect(admin.shop).toEqual({ select: { id: true, name: true } });
  });

  it("does not widen the buyer's or the seller's detail with the shop", () => {
    expect((orderDetailSelect("buyer") as Record<string, any>).shop).toBeUndefined();
    expect((orderDetailSelect("seller") as Record<string, any>).shop).toBeUndefined();
  });
});

describe("what the route hands back", () => {
  it("carries the shop's id and name to the admin", async () => {
    const { res, next } = await run("admin");
    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].order.shop).toEqual({ id: "shop-1", name: "Cairo Bazaar" });
  });

  it("carries nothing else from the shop row", async () => {
    const { res } = await run("admin");
    const shop = res.json.mock.calls[0][0].order.shop;
    expect(shop).not.toHaveProperty("ownerId");
    expect(shop).not.toHaveProperty("balance");
    expect(shop).not.toHaveProperty("stripeAccountId");
    expect(shop).not.toHaveProperty("email");
    expect(shop).not.toHaveProperty("isDeleted");
  });

  it("gives the seller no shop block, because the seller is the shop", async () => {
    const { res, next } = await run("seller");
    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].order).not.toHaveProperty("shop");
  });

  it("gives the buyer no shop block either", async () => {
    const { res } = await run("user");
    expect(res.json.mock.calls[0][0].order).not.toHaveProperty("shop");
  });
});
