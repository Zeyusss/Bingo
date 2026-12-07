// Money that never reached the seller, and a seller whose payouts stopped
// working, both used to be acknowledged and dropped.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    sellers: { findFirst: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { stripe } from "../../apps/order-service/src/controllers/order/shared";
import { createOrder } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;
const cache = redis as any;
const webhooks = (stripe as any).webhooks;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (type: string, object: Record<string, any>) => {
  webhooks.constructEvent.mockReturnValue({ id: "evt_x1", type, data: { object } });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res };
};

beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.sellers.findFirst.mockResolvedValue({ id: "seller-1", email: "seller@example.com" });
});

describe("a transfer or payout that failed", () => {
  it("tells an admin the money did not reach the seller", async () => {
    const { res } = await run("payout.failed", {
      id: "po_1",
      amount: 125000,
      currency: "egp",
      destination: "acct_1",
      failure_message: "account closed",
    });

    expect(db.notifications.create).toHaveBeenCalled();
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.title).toBe("Seller payout failed");
    expect(notice.message).toContain("1250.00");
    expect(notice.message).toContain("account closed");
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("marks the event processed so Stripe stops retrying", async () => {
    await run("transfer.failed", { id: "tr_1", amount: 5000, currency: "egp", destination: "acct_1" });

    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_x1", "processed", "EX", 86400);
  });
});

describe("an account that lost the ability to sell", () => {
  it("tells the seller and an admin, once", async () => {
    await run("account.updated", { id: "acct_1", charges_enabled: false, payouts_enabled: true });

    const receivers = db.notifications.create.mock.calls.map((c: any) => c[0].data.receiverId);
    expect(receivers).toContain("seller-1");
    expect(receivers).toContain("admin-1");
    expect(cache.set).toHaveBeenCalledWith("stripe-account-disabled:acct_1", "1", "EX", 604800);
  });

  it("does not message again inside the week", async () => {
    cache.get.mockImplementation(async (key: string) =>
      key.startsWith("stripe-account-disabled:") ? "1" : null,
    );

    await run("account.updated", { id: "acct_1", charges_enabled: false, payouts_enabled: false });

    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("says nothing while the account is healthy", async () => {
    await run("account.updated", { id: "acct_1", charges_enabled: true, payouts_enabled: true });

    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(db.sellers.findFirst).not.toHaveBeenCalled();
  });
});
