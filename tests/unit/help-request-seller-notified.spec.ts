// Row 316: a buyer's help request gave the seller 48 hours to answer and never
// told the seller it existed. The row carried sellerNotifiedAt and
// sellerFirstReplyAt, and nothing in the codebase ever wrote either, so the
// seller learned about the ask only when it turned into a case against them.
//
// sellerNotifiedAt means "the seller was told", so it is written only when the
// notification was actually created: a row that claims a notice which never
// went out is worse than one that admits the seller was never reached.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn() },
    order_cases: { findFirst: jest.fn() },
    help_requests: { create: jest.fn(), update: jest.fn(), findFirst: jest.fn() },
    shops: { findUnique: jest.fn() },
    notifications: { create: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  return { __esModule: true, default: prisma };
});
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    success: jest.fn(),
    debug: jest.fn(),
  }),
}));

import prisma from "@packages/libs/prisma";
import { createHelpRequest } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;

const order = {
  id: "order-1",
  shopId: "shop-1",
  userId: "buyer-1",
  status: "Shipped",
  isDeleted: false,
  refundStatus: null,
  estimatedDeliveryAt: null,
};

const helpRow = { id: "help-1", orderId: "order-1", userId: "buyer-1", shopId: "shop-1" };

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (body: Record<string, any> = {}) => {
  const res = makeRes();
  const next = jest.fn();
  await createHelpRequest(
    {
      body: {
        orderId: "order-1",
        type: "damaged",
        message: "The mug arrived with a crack down the side.",
        ...body,
      },
      user: { id: "buyer-1" },
    } as any,
    res,
    next,
  );
  return { res, next };
};

const stampCalls = () =>
  db.help_requests.update.mock.calls.map((call: any[]) => call[0]);

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue(order);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.help_requests.create.mockResolvedValue(helpRow);
  db.help_requests.update.mockResolvedValue(helpRow);
  db.shops.findUnique.mockResolvedValue({ sellerId: "seller-1" });
  db.notifications.create.mockResolvedValue({ id: "notification-1" });
});

describe("a help request tells the seller", () => {
  it("notifies the shop's seller, on the order they have to answer about", async () => {
    await run();

    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const data = db.notifications.create.mock.calls[0][0].data;
    expect(data.receiverId).toBe("seller-1");
    expect(data.creatorId).toBe("buyer-1");
    expect(data.redirect_link).toBe("/dashboard/orders");
    // The seller has to be able to tell which order and what kind of problem
    // without opening anything: the notification is the whole message.
    expect(data.title).toMatch(/help/i);
    expect(data.message).toMatch(/damaged/i);
    expect(data.message).toMatch(/crack down the side/);
  });

  it("stamps sellerNotifiedAt when the notification was written", async () => {
    await run();

    const calls = stampCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].where).toEqual({ id: "help-1" });
    expect(calls[0].data.sellerNotifiedAt).toBeInstanceOf(Date);
  });

  it("does not write sellerFirstReplyAt", async () => {
    // Nobody has replied yet. The field belongs to the seller's answer, and
    // stamping it here would claim an answer that does not exist.
    await run();
    for (const call of stampCalls()) {
      expect(Object.keys(call.data)).not.toContain("sellerFirstReplyAt");
    }
  });

  it("returns the row as it stands after the stamp, not the one read before it", async () => {
    // A client that got the pre-stamp row saw sellerNotifiedAt: null for a
    // notice that had just gone out.
    const stamped = { ...helpRow, sellerNotifiedAt: new Date("2026-12-06T15:00:00Z") };
    db.help_requests.update.mockResolvedValue(stamped);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].helpRequest.sellerNotifiedAt).toEqual(stamped.sellerNotifiedAt);
  });

  it("writes the notice and the stamp in one transaction", async () => {
    // Split in two, a stamp that failed after the notice landed recorded "the
    // seller was not told" about a seller who was told.
    await run();
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("when the seller cannot be reached", () => {
  it("does not stamp a notice that never went out when the shop has no seller", async () => {
    db.shops.findUnique.mockResolvedValue(null);
    const { res } = await run();

    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(stampCalls()).toHaveLength(0);
    // The buyer's ask is still their record: a missing seller row must not cost
    // them the request they are entitled to make.
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("does not stamp when the notification write fails, and keeps the request", async () => {
    db.notifications.create.mockRejectedValue(new Error("mongo is down"));
    const { res, next } = await run();

    expect(stampCalls()).toHaveLength(0);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("the seller's answer", () => {
  it.skip("stamps sellerFirstReplyAt the first time the seller answers - needs a seller answer route and a database", () => {
    // There is no seller-facing reply route in this codebase: nothing lets a
    // shop answer a help request, so there is no writer to stamp the field from
    // and an end-to-end test would need the route, a real database, and a
    // decision about where the answer lands. Recorded here so the gap is in the
    // suite rather than in a comment nobody reads.
  });
});
