// Row 316: a buyer's help request gave the seller 48 hours to answer and never
// told the seller it existed. The row carried sellerNotifiedAt and
// sellerFirstReplyAt, and nothing in the codebase wrote either, so the seller
// learned about the ask only when it turned into a case against them.
//
// sellerNotifiedAt is still written here, when the seller is told. Row 484 gave
// sellerFirstReplyAt its writer: the seller's answer to the request, which is
// why the last block in this file drives that route rather than skipping it.
//
// The notice and the stamp are one write: sellerNotifiedAt means "the seller was
// told", so a stamp that failed after the notice landed must not be able to
// record the opposite. That is only proved if the transaction client is a
// different object from the outer one - with a mock that hands the same client
// back, a write moved outside the transaction passes just as happily.
jest.mock("@packages/libs/prisma", () => {
  // A distinct client, the way a real transaction gives you one.
  const tx = {
    notifications: { create: jest.fn() },
    help_requests: { update: jest.fn(), updateMany: jest.fn() },
    message: { create: jest.fn() },
    // The answer can move an open case back to a person, in the same transaction.
    order_cases: { findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(),
      // The ask route asks the open-case question in the database's own types as well as through
      // the typed filter, and that read is aggregateRaw. A double without it throws, the route
      // answers through next(err), and every case here reads as a missing notification.
      aggregateRaw: jest.fn(async () => []) },
    case_events: { create: jest.fn() },
  };
  const prisma: any = {
    orders: { findUnique: jest.fn() },
    order_cases: { findFirst: jest.fn(), findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    help_requests: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    notifications: { create: jest.fn() },
    conversationGroup: { findFirst: jest.fn() },
    message: { create: jest.fn() },
  };
  // Wired through the shared double: the callback is handed the double's tx client, so a
  // write the product code makes on the root client while that transaction is open is
  // recorded and refused instead of landing in the same fake and looking like a write
  // inside the transaction.
  const double = require("../helpers/transaction-double").transactionDouble(prisma, { tx });
  prisma.$transaction = jest.fn(double.$transaction);
  (globalThis as any).__double = double;
  prisma.__tx = tx;
  return { __esModule: true, default: double.root };
});
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  // The reopen clears the marker its own decision left, so every factory that stubs this module
  // needs the member or the call is `undefined` at runtime and the suite passes for the wrong reason.
  clearDecidedMarker: jest.fn(async () => {}),
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));
// No Redis in this spec: the answer announces itself through the unseen counter
// and the live bus, and the real client dials 127.0.0.1:6379. With nothing
// listening, every call waits out the client's 5000 ms command timeout, which is
// also jest's per-test timeout, so the spec passes only on a machine that happens
// to run a Redis. The client is replaced here so it never runs one.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => null),
    set: jest.fn(async () => "OK"),
    del: jest.fn(async () => 1),
    sadd: jest.fn(async () => 1),
    srem: jest.fn(async () => 1),
    scard: jest.fn(async () => 0),
    expire: jest.fn(async () => 1),
    publish: jest.fn(async () => 1),
  },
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
import { answerHelpRequest, createHelpRequest } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;
const tx = db.__tx;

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

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue(order);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.findMany.mockResolvedValue([]);
  db.help_requests.create.mockResolvedValue(helpRow);
  db.help_requests.update.mockResolvedValue(helpRow);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  db.notifications.create.mockResolvedValue({ id: "notification-1" });
  db.help_requests.findUnique.mockResolvedValue(helpRow);
  db.conversationGroup.findFirst.mockResolvedValue({ id: "conv-1" });
  db.message.create.mockResolvedValue({ id: "msg-outer" });
  tx.notifications.create.mockResolvedValue({ id: "notification-1" });
  tx.help_requests.update.mockResolvedValue(helpRow);
  tx.help_requests.updateMany.mockResolvedValue({ count: 1 });
  tx.order_cases.findMany.mockResolvedValue([]);
  tx.message.create.mockResolvedValue({ id: "msg-1" });
});

describe("a help request tells the seller", () => {
  it("notifies the shop's seller, on the order they have to answer about", async () => {
    await run();

    expect(tx.notifications.create).toHaveBeenCalledTimes(1);
    const data = tx.notifications.create.mock.calls[0][0].data;
    expect(data.receiverId).toBe("seller-1");
    expect(data.creatorId).toBe("buyer-1");
    // Row 484: the notice points at the screen the seller answers from. The
    // order list it used to point at had no answer on it anywhere.
    expect(data.redirect_link).toBe("/dashboard/help-requests");
    // The seller has to be able to tell which order and what kind of problem
    // without opening anything: the notification is the whole message.
    expect(data.title).toMatch(/help/i);
    expect(data.message).toMatch(/damaged/i);
    expect(data.message).toMatch(/crack down the side/);
  });

  it("writes the notice and the stamp through the transaction client, not the outer one", async () => {
    // This is the assertion that fails if either write is moved back out: a
    // split write is exactly what records "the seller was not told" about a
    // seller who was told.
    await run();

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.notifications.create).toHaveBeenCalledTimes(1);
    expect(tx.help_requests.update).toHaveBeenCalledTimes(1);
    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(db.help_requests.update).not.toHaveBeenCalled();
  });

  it("stamps sellerNotifiedAt when the notification was written", async () => {
    await run();

    const call = tx.help_requests.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: "help-1" });
    expect(call.data.sellerNotifiedAt).toBeInstanceOf(Date);
  });

  it("does not write sellerFirstReplyAt", async () => {
    // Nobody has replied yet. The field belongs to the seller's answer, and
    // stamping it here would claim an answer that does not exist.
    await run();
    for (const call of tx.help_requests.update.mock.calls) {
      expect(Object.keys(call[0].data)).not.toContain("sellerFirstReplyAt");
    }
  });

  it("returns the row as it stands after the stamp, not the one read before it", async () => {
    const stamped = { ...helpRow, sellerNotifiedAt: new Date("2026-12-06T15:00:00Z") };
    tx.help_requests.update.mockResolvedValue(stamped);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].helpRequest.sellerNotifiedAt).toEqual(stamped.sellerNotifiedAt);
  });
});

describe("when the seller cannot be reached", () => {
  it("does not stamp a notice that never went out when the shop has no seller", async () => {
    db.shops.findUnique.mockResolvedValue(null);
    const { res } = await run();

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.notifications.create).not.toHaveBeenCalled();
    expect(tx.help_requests.update).not.toHaveBeenCalled();
    // The buyer's ask is still their record: a missing seller row must not cost
    // them the request they are entitled to make.
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("does not stamp when the notification write fails, and keeps the request", async () => {
    tx.notifications.create.mockRejectedValue(new Error("mongo is down"));
    const { res, next } = await run();

    expect(tx.help_requests.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("the seller's answer", () => {
  // Row 484 gave sellerFirstReplyAt its writer: the seller's answer to a help
  // request. This file's transaction client is a different object from the outer
  // one, so this is where "the stamp rides the answer's transaction" can be
  // proved - moved outside, every assertion below fails.
  const answer = async (value = "accept") => {
    const res = makeRes();
    const next = jest.fn();
    await answerHelpRequest(
      { seller: { id: "seller-1" }, params: { id: "help-1" }, body: { answer: value } } as any,
      res,
      next,
    );
    return { res, next };
  };

  it("stamps sellerFirstReplyAt in the transaction that writes the line and the notice", async () => {
    const { res, next } = await answer();

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);

    // The claim, and the stamp it takes.
    expect(tx.help_requests.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.help_requests.updateMany.mock.calls[0][0].data.sellerFirstReplyAt).toBeInstanceOf(Date);
    // The line and the notice, through the same client.
    expect(tx.message.create).toHaveBeenCalledTimes(1);
    expect(tx.notifications.create).toHaveBeenCalledTimes(1);
    // And none of the three through the outer client.
    expect(db.help_requests.updateMany).not.toHaveBeenCalled();
    expect(db.message.create).not.toHaveBeenCalled();
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("stamps a decline too: silence is not an answer", async () => {
    const { res } = await answer("decline");

    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.help_requests.updateMany.mock.calls[0][0].data.sellerFirstReplyAt).toBeInstanceOf(Date);
  });
});

// The class this file was migrated for, made self-detecting: a file whose transactions
// never reach the double, or whose writes escape it, fails here rather than passing on a
// callback that ran somewhere else. afterAll, not afterEach: a refusal case that answers
// before any transaction is opened is legitimate, a file where none of them reaches the
// double is not.
afterAll(() => {
  const double = (globalThis as any).__double;
  double.assertTransactionRan();
  double.assertNoEscapes();
});
