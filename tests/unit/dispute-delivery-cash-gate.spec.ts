// The delivery-problem gate asks the same question the page does (row 2561).
//
// The buyer's page offers "report a delivery problem" on a cash order, and the server refused it
// with `order.paymentMethod !== "Cash on Delivery"`. The column stores whatever the checkout wrote,
// so a row stored as "COD" or "cash on delivery" was offered the control and then told it could not
// be reported - the one route a buyer has to stop the auto-confirm, closed on a spelling.
//
// The gate is the subject, not the predicate: the predicate was never the broken part, so these
// cases drive the route and read the row it left behind.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warning: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import prisma from "@packages/libs/prisma";
import { disputeDelivery } from "../../apps/order-service/src/controllers/order/orders";
import { prismaDouble } from "../helpers/prisma-double";

const SCHEMA = {
  orders: [
    "id", "userId", "shopId", "status", "paymentMethod", "deliveryStatus", "deliveryConfirmedAt",
    "deliveryDisputedAt", "deliveryDisputeNote", "stateVersion", "lastEventAt", "stateProjection",
    "isDeleted", "deletedAt", "createdAt", "updatedAt", "total", "sessionId", "paymentIntentId",
    "refundStatus", "refundedMinor", "refundSettledMinor", "shop", "orderNumber",
  ],
  shops: ["id", "sellerId"],
  // The delivery gate reads the order's log head now, so the double has to be able to answer the
  // log: an empty log is the ordinary answer for a row nothing has been recorded against, and a
  // double without the model throws instead of answering.
  order_events: ["id", "orderId", "seq", "kind", "actorType", "actorId", "at", "data", "idempotencyKey", "createdAt", "position"],
  notifications: ["id", "title", "message", "creatorId", "receiverId", "redirect_link"],
  users: ["id", "name", "email", "role"],
};

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

let double: ReturnType<typeof prismaDouble>;
const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const delivered = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  isDeleted: false,
  stateVersion: 0,
  shop: { sellerId: "seller-1" },
  ...over,
});

const report = async (row: Record<string, any>) => {
  double.setRows("orders", [row]);
  const res = makeRes();
  const next = jest.fn();
  await disputeDelivery(
    { params: { orderId: ORDER_ID }, user: { id: "buyer-1" }, body: { note: "the box was empty" } } as any,
    res,
    next,
  );
  return { res, next };
};

const storedOrder = () => double.rows.orders[0] as any;

beforeEach(() => {
  double = prismaDouble(SCHEMA, { orders: [], notifications: [], users: [], order_events: [] });
  for (const key of Object.keys(db)) delete db[key];
  Object.assign(db, double.client);
  jest.clearAllMocks();
});

describe("the delivery-problem gate accepts any paid order that has been delivered and is still pending", () => {
  it("accepts a row stored as COD", async () => {
    // The row this cut exists for: the page offers the control, the column says COD.
    const { res, next } = await report(delivered({ paymentMethod: "COD" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
    expect(storedOrder().deliveryDisputeNote).toBe("the box was empty");
  });

  it("accepts a row stored as cash-on-delivery", async () => {
    const { res, next } = await report(delivered({ paymentMethod: "Cash-on-Delivery" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
  });

  it("still accepts the spelling the compare used to require", async () => {
    const { res, next } = await report(delivered({ paymentMethod: "Cash on Delivery" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe("the gate still refuses what it is for", () => {
  it("accepts a card order, because the buyer's route does not depend on how they paid", async () => {
    // This case used to assert the refusal. The report and the refund are different questions:
    // this one is "may the buyer stop the auto-confirm", and the answer does not depend on the
    // method. What the method decides is which arm sends the money back, and that is the
    // resolution's, asserted in resolve-dispute.spec.ts.
    const { res, next } = await report(delivered({ paymentMethod: "Credit Card" }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(storedOrder().deliveryDisputedAt).toBeInstanceOf(Date);
    expect(storedOrder().deliveryDisputeNote).toBe("the box was empty");
  });

  it("refuses a row that has not been delivered, whatever it was paid with", async () => {
    const { next } = await report(delivered({ paymentMethod: "COD", deliveryStatus: "Shipped" }));

    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toMatch(/has not been delivered/i);
  });

  it("refuses a second report on the same order", async () => {
    const { next } = await report(delivered({ paymentMethod: "COD", deliveryDisputedAt: new Date() }));

    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toMatch(/already reported/i);
  });
});
