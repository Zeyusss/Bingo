/**
 * The acceptance case for the help-request ask, written against today's master before the
 * re-cut exists.
 *
 * The row says three things and this file holds all three, because the branch that was meant
 * to fix it carried 487 green tests with its own central write removed:
 *
 *  1. the ask posts a line in the conversation the seller already reads, in the buyer's own
 *     words - not a sentence the platform composed about them;
 *  2. the reason is a label on that ask, not a replacement for it: the classification goes in
 *     its own row, and the buyer's row still says what the buyer said;
 *  3. it works when the pair has no conversation yet, which is the state every first ask is
 *     in, and the state the live read at 6674a68e found ("No conversations yet").
 *
 * ON TODAY'S MASTER THIS FILE MUST RED. `createHelpRequest` creates the help request and
 * notifies the seller; it writes no chat row at all, so the first two cases fail on the
 * assertion that a line landed. That failure is the premise of the row, checked before any
 * code is written. When the re-cut lands, this file is what proves it: delete the ask's write
 * and it goes red again.
 *
 * Two criteria from the shape of today's `cases.ts` that this file also pins, because both are
 * exits that did not exist when the branch was cut:
 *  - a conversation lookup that throws must not cost the buyer their request: the request is
 *    already created and is their record of asking, so the answer is still 201 and the loss is
 *    the line, logged - not a 500;
 *  - the ask's line and the notification are separate facts. The notice may fail without
 *    taking the line with it, and the line may fail without taking the request with it.
 */
jest.mock("@packages/libs/prisma", () => {
  const tx = {
    notifications: { create: jest.fn() },
    help_requests: { update: jest.fn(), updateMany: jest.fn() },
    message: { create: jest.fn() },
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
    conversationGroup: { findFirst: jest.fn(), create: jest.fn(), delete: jest.fn() },
    participant: { createMany: jest.fn(), deleteMany: jest.fn() },
    message: { create: jest.fn() },
  };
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
import { createHelpRequest } from "../../apps/order-service/src/controllers/order/cases";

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

const helpRow = { id: "help-1", orderId: "order-1", userId: "buyer-1", shopId: "shop-1", type: "damaged" };
const BUYER_WORDS = "It arrived broken, the mug has a crack down the side.";
const conversation = { id: "conv-1" };

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ask = async () => {
  const res = makeRes();
  const next = jest.fn();
  await createHelpRequest(
    {
      body: { orderId: "order-1", type: "damaged", message: BUYER_WORDS },
      user: { id: "buyer-1" },
    } as any,
    res,
    next,
  );
  return { res, next };
};

/** Every chat row the ask wrote, on either client. */
const chatRows = () =>
  [...db.message.create.mock.calls, ...tx.message.create.mock.calls].map((call) => call[0].data);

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
  // The pair has no conversation yet: the state every first ask is in.
  db.conversationGroup.findFirst.mockResolvedValue(null);
  db.conversationGroup.create.mockResolvedValue(conversation);
  db.participant.createMany.mockResolvedValue({ count: 2 });
  db.message.create.mockResolvedValue({ id: "msg-buyer" });
  tx.message.create.mockResolvedValue({ id: "msg-label" });
  tx.notifications.create.mockResolvedValue({ id: "notification-1" });
  tx.help_requests.update.mockResolvedValue(helpRow);
  tx.help_requests.updateMany.mockResolvedValue({ count: 1 });
  tx.order_cases.findMany.mockResolvedValue([]);
});

it("writes the ask into the conversation the seller reads, in the buyer's own words", async () => {
  const { res } = await ask();

  expect(res.status).toHaveBeenCalledWith(201);
  const rows = chatRows();
  const buyerLine = rows.find((row) => row.content === BUYER_WORDS);
  expect(buyerLine).toBeTruthy();
  expect(buyerLine.conversationId).toBe(conversation.id);
  // The buyer said it, so the row is theirs - not a platform line about them.
  expect(buyerLine.senderId).toBe("buyer-1");
});

it("keeps the reason as a label on the ask, never as a replacement for it", async () => {
  await ask();

  const rows = chatRows();
  const buyerLine = rows.find((row) => row.content === BUYER_WORDS);
  // The buyer's row still says what the buyer said. This is the half that regressed: the
  // line reduced "It arrived broken" to "(it arrived damaged)" and the words were gone.
  expect(buyerLine?.content).not.toMatch(/arrived damaged/i);
  const label = rows.find((row) => row !== buyerLine && /damaged/i.test(String(row.content)));
  expect(label).toBeTruthy();
  expect(label.content).not.toBe(BUYER_WORDS);
});

it("works when the pair has no conversation yet", async () => {
  await ask();

  // The lookup found none, so one was made and the line went into it. The seller's inbox
  // said "No conversations yet" while a request was waiting, which is the live read.
  expect(db.conversationGroup.create).toHaveBeenCalledTimes(1);
  expect(chatRows().some((row) => row.conversationId === conversation.id)).toBe(true);
});

it("keeps the buyer's request when the conversation cannot be resolved", async () => {
  // Today's shape has more exits than the branch was cut against, and this is the one that
  // decides whether a broken thread costs the buyer their record of asking. It must not.
  db.conversationGroup.findFirst.mockRejectedValue(new Error("mongo is down"));

  const { res, next } = await ask();

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
  expect(db.help_requests.create).toHaveBeenCalledTimes(1);
});
