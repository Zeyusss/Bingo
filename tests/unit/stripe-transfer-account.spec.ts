// Money that never reached the seller used to be acknowledged and dropped:
// transfer.failed and payout.failed carry it now.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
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

// The seller's Stripe account no longer gates a card sale: the platform collects
// every card payment, so nothing in the product reads charges_enabled or
// payouts_enabled any more - payment.ts's checkout guard went with the
// destination charge, and stripe-connect-status reads the account live from
// Stripe for the one screen that shows it. The webhook answered this event by
// telling the seller their card orders could not be placed and sending an admin
// to chase it. Both sentences stopped being true the moment card checkout
// stopped asking the account, and the branch writes nothing anyone reads, so it
// is gone rather than reworded.
describe("an account whose Stripe profile is limited", () => {
  it("notifies nobody, because nothing consults the account", async () => {
    const { res } = await run("account.updated", {
      id: "acct_1",
      charges_enabled: false,
      payouts_enabled: false,
    });

    expect(db.notifications.create).not.toHaveBeenCalled();
    // Marked processed, so a redelivery inside the day is a no-op rather than a
    // second trip through the handler.
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_x1", "processed", "EX", 86400);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  // Pins the acknowledgement, not the deletion: this case passes with the
  // branch removed and with it put back, because a healthy account notified
  // nobody either way. What it protects is the 200 - Stripe must stop retrying -
  // so it is here as a contract, and the case above is the one that carries the
  // behaviour.
  it("is still acknowledged rather than retried", async () => {
    const { res } = await run("account.updated", {
      id: "acct_1",
      charges_enabled: true,
      payouts_enabled: true,
    });

    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
