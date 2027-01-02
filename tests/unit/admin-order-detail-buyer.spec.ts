// The admin order detail had no buyer at all, so support could not reach the
// person who paid. The list deliberately narrows its buyer to {id, name} - a
// comment there says so, about leaking by default - and the detail is the one
// place the email belongs.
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
    // The detail's case reads are the both-types aggregation now; this page never asserts on
    // them, so the double answers the ordinary "no case on this order".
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

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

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
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  // The user row as it sits in the database: the response must carry only the
  // two fields the admin detail asks for.
  db.users.findUnique.mockResolvedValue({
    name: "Zeyad",
    email: "buyer@example.test",
    phone: "+201000000000",
    role: "user",
    tokenVersion: 3,
    isDeleted: false,
  });
});

describe("admin order detail", () => {
  it("carries the buyer's name and email", async () => {
    const { res, next } = await run("admin");
    expect(next).not.toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.order.user).toEqual({ name: "Zeyad", email: "buyer@example.test" });
  });

  it("asks for exactly those two fields, not the user row", async () => {
    await run("admin");
    expect(db.users.findUnique).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { name: true, email: true },
    });
  });

  it("carries nothing else from the user row", async () => {
    const { res } = await run("admin");
    const user = res.json.mock.calls[0][0].order.user;
    expect(user).not.toHaveProperty("phone");
    expect(user).not.toHaveProperty("role");
    expect(user).not.toHaveProperty("tokenVersion");
    expect(user).not.toHaveProperty("id");
  });
});

describe("the other audiences", () => {
  it("gives the seller no buyer and does not read the user row", async () => {
    const { res, next } = await run("seller");
    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].order).not.toHaveProperty("user");
    expect(db.users.findUnique).not.toHaveBeenCalled();
  });

  it("gives the buyer no buyer block either", async () => {
    const { res } = await run("user");
    expect(res.json.mock.calls[0][0].order).not.toHaveProperty("user");
    expect(db.users.findUnique).not.toHaveBeenCalled();
  });
});
