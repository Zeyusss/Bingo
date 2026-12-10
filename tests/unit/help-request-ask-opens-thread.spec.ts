// The ask opens the thread, against a shop nobody has ever talked to.
//
// This is the case the whole feature stands on and the one nothing asserted: the
// reviewer deleted the line-writing call from createHelpRequest and 487 tests passed,
// so the claim "the ask opens the thread" had no test behind it at all. The other spec
// covers the shape of the rows; this one drives the controller end to end through the
// real findOrCreatePairConversation, with no prior conversation to find, and asserts
// the three things that make the seller's inbox non-empty: the pair's conversation
// exists, both people are in it, and the row carries the buyer's own words.
const txMessageCreate = jest.fn();
const tx = {
  message: { create: txMessageCreate },
  notifications: { create: jest.fn() },
  help_requests: { update: jest.fn(), updateMany: jest.fn() },
  order_cases: { findFirst: jest.fn(), updateMany: jest.fn() },
  case_events: { create: jest.fn() },
};
const conversationCreate = jest.fn();
const participantCreateMany = jest.fn();
const conversationFindFirst = jest.fn();

const db: any = {
  orders: { findUnique: jest.fn() },
  order_cases: { findFirst: jest.fn() },
  help_requests: { create: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  shops: { findUnique: jest.fn() },
  notifications: { create: jest.fn() },
  conversationGroup: { findFirst: conversationFindFirst, create: conversationCreate },
  participant: { createMany: participantCreateMany },
  message: { create: jest.fn() },
  $transaction: jest.fn(async (fn: any) => fn(tx)),
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));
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
jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: jest.fn(async () => true),
  unseenMessageKey: (a: string, b: string, c: string) => `${a}:${b}:${c}`,
}));
jest.mock("@packages/libs/redis/chat-live-bus", () => ({
  publishChatLive: jest.fn(async () => true),
}));

import { createHelpRequest } from "../../apps/order-service/src/controllers/order/cases";
import { incrementUnseenCount } from "@packages/libs/redis/message.redis";

const WORDS = "The mug arrived with a crack down the side, and the box was open.";

const order = {
  id: "order-1",
  shopId: "shop-1",
  userId: "buyer-1",
  status: "Shipped",
  isDeleted: false,
  refundStatus: null,
  estimatedDeliveryAt: null,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue(order);
  db.order_cases.findFirst.mockResolvedValue(null);
  db.help_requests.create.mockResolvedValue({ id: "help-1", orderId: "order-1", shopId: "shop-1" });
  db.help_requests.update.mockResolvedValue({ id: "help-1" });
  db.help_requests.findUnique.mockResolvedValue({ id: "help-1", orderId: "order-1", userId: "buyer-1", shopId: "shop-1" });
  db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  db.notifications.create.mockResolvedValue({ id: "notification-1" });
  tx.notifications.create.mockResolvedValue({ id: "notification-1" });
  tx.help_requests.update.mockResolvedValue({ id: "help-1" });
  tx.help_requests.updateMany.mockResolvedValue({ count: 1 });
  // No conversation has ever existed for this pair: the find returns nothing, and the
  // twin check after the create returns nothing either.
  conversationFindFirst.mockResolvedValue(null);
  conversationCreate.mockResolvedValue({ id: "conv-new", createdAt: new Date("2026-01-01T00:00:00Z") });
  participantCreateMany.mockResolvedValue({ count: 2 });
  txMessageCreate.mockResolvedValueOnce({ id: "msg-ask" }).mockResolvedValueOnce({ id: "msg-label" });
});

const ask = async () => {
  const res = makeRes();
  const next = jest.fn();
  await createHelpRequest(
    { body: { orderId: "order-1", type: "damaged", message: WORDS }, user: { id: "buyer-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

it("opens the pair's conversation when the shop has never been talked to", async () => {
  await ask();

  expect(conversationCreate).toHaveBeenCalledTimes(1);
  const data = conversationCreate.mock.calls[0][0].data;
  expect(data.creatorId).toBe("buyer-1");
  expect(data.participantIds).toEqual(["buyer-1", "seller-1"]);
});

it("puts both people in it, the buyer and the shop's seller", async () => {
  await ask();

  expect(participantCreateMany).toHaveBeenCalledTimes(1);
  const rows = participantCreateMany.mock.calls[0][0].data;
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual({ conversationId: "conv-new", userId: "buyer-1" });
  expect(rows[1]).toEqual({ conversationId: "conv-new", sellerId: "seller-1" });
});

it("writes the buyer's words as the buyer, in the conversation it just opened", async () => {
  await ask();

  const written = txMessageCreate.mock.calls[0][0].data;
  expect(written.conversationId).toBe("conv-new");
  expect(written.senderType).toBe("user");
  expect(written.senderId).toBe("buyer-1");
  expect(written.kind).toBe("message");
  expect(written.content).toBe(WORDS);
});

it("tells the seller and not the buyer: the badge is the seller's", async () => {
  await ask();

  const sides = (incrementUnseenCount as jest.Mock).mock.calls.map((call: any[]) => call[0]);
  expect(sides).toEqual(["seller", "seller"]);
});
