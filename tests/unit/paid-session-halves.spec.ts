// Two halves of the same webhook branch:
//  - a paid session can hold a pending order and an abandoned one at once, and
//    reading only the pending half stranded the rest;
//  - a success on a session the buyer has already replaced must not put the
//    old cart in Paid next to the new one.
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

const completeOrders = jest.fn();
const handlePaidOrderOutOfStock = jest.fn();
const tellBuyerAboutTheRefund = jest.fn();
class OutOfStockError extends Error {}
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...a: any[]) => completeOrders(...a),
  handlePaidOrderOutOfStock: (...a: any[]) => handlePaidOrderOutOfStock(...a),
  tellBuyerAboutTheRefund: (...a: any[]) => tellBuyerAboutTheRefund(...a),
  OutOfStockError,
}));

const processRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: jest.fn(),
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

const pending = { id: "o1", status: "pending_payment", total: 100, items: [] };
const abandoned = { id: "o2", status: "abandoned", total: 50, items: [] };

const run = async () => {
  webhooks.constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: { object: { id: "pi_1", metadata: { sessionId: "session-1", userId: "user-1" } } },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  db.users.findUnique.mockResolvedValue({ id: "user-1", name: "Zeyad", email: "z@example.com" });
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
});

describe("a paid session that is half pending and half abandoned", () => {
  it("claims both halves in one completion", async () => {
    db.orders.findMany.mockResolvedValue([pending, abandoned]);

    await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [candidates, , , , statuses] = completeOrders.mock.calls[0];
    expect(candidates.map((o: any) => o.id)).toEqual(["o1", "o2"]);
    expect(statuses).toEqual(["pending_payment", "abandoned"]);
  });
});

describe("a success on a session the buyer already replaced", () => {
  beforeEach(() => {
    db.orders.findMany.mockResolvedValue([abandoned]);
    // The newer session holds a live order, so the old payment really is late.
    db.orders.findFirst.mockResolvedValue({ id: "order-new" });
    cache.get.mockImplementation(async (key: string) =>
      key.startsWith("payment-session-user:") ? "session-2" : null,
    );
  });

  it("completes nothing and refunds the whole payment", async () => {
    const { res } = await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_1", total: 0 }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("closes the old orders as cancelled and tells the buyer", async () => {
    await run();

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "o2", status: "abandoned" },
      data: expect.objectContaining({ status: "Cancelled", refundStatus: "refunded", paymentIntentId: "pi_1" }),
    });
    expect(tellBuyerAboutTheRefund).toHaveBeenCalled();
  });

  it("keeps a failed refund visible as pending", async () => {
    processRefund.mockRejectedValue(new Error("stripe down"));

    await run();

    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
    expect(cache.set).toHaveBeenCalledWith("stripe-event:evt_1", "needs-reconciliation", "EX", 86400);
  });

  it("still reopens the abandoned orders when no newer session exists", async () => {
    cache.get.mockResolvedValue(null);
    db.orders.findMany.mockResolvedValue([abandoned]);

    await run();

    expect(processRefund).not.toHaveBeenCalled();
    expect(completeOrders).toHaveBeenCalledTimes(1);
  });
});
