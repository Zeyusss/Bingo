// The ask, as the seller and the buyer each read it.
//
// Zeyad's requirement: the ask arrives in the buyer's own words, with the reason as a
// label and not a replacement. The shape that makes that true for both readers at once
// is the buyer's own message - their words, as their row - with a neutral label beside
// it. A single system sentence quoting them in the third person cannot be right in the
// thread they are reading: "The buyer asked..." is third person about the buyer, and
// "Open the order to reply" is an instruction written for the seller.
//
// What this pins: the row is theirs and carries their words unchanged, the label names
// no person and gives no instruction, the badge is the seller's and not the buyer's, and
// the label comes after the words it labels.
const txMessageCreate = jest.fn();
const tx = {
  message: { create: txMessageCreate },
  notifications: { create: jest.fn() },
  help_requests: { update: jest.fn(), updateMany: jest.fn() },
  order_cases: { findFirst: jest.fn(), updateMany: jest.fn() },
  case_events: { create: jest.fn() },
};
const db: any = {
  orders: { findUnique: jest.fn() },
  order_cases: { findFirst: jest.fn() },
  help_requests: { create: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  shops: { findUnique: jest.fn() },
  notifications: { create: jest.fn() },
  conversationGroup: { findFirst: jest.fn() },
  participant: { createMany: jest.fn() },
  message: { create: jest.fn() },
  $transaction: jest.fn(async (fn: any) => fn(tx)),
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));
// Hoisted so a case can read what the ask path logged: the difference between "the
// shop has no seller row" and "the lookup threw" is the whole point of the strict
// variant, and a log line is the only place that difference is visible.
const logWarning = jest.fn();
const logError = jest.fn();
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: logWarning,
    error: logError,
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
import { publishChatLive } from "@packages/libs/redis/chat-live-bus";
import { SYSTEM_SENDER_ID, SYSTEM_SENDER_TYPE } from "../../apps/order-service/src/utils/help-request-answer";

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

const ask = async (message = WORDS) => {
  const res = makeRes();
  const next = jest.fn();
  await createHelpRequest(
    { body: { orderId: "order-1", type: "damaged", message }, user: { id: "buyer-1" } } as any,
    res,
    next,
  );
  return { res, next };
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
  db.conversationGroup.findFirst.mockResolvedValue({ id: "conv-1" });
  tx.notifications.create.mockResolvedValue({ id: "notification-1" });
  tx.help_requests.update.mockResolvedValue({ id: "help-1" });
  tx.help_requests.updateMany.mockResolvedValue({ count: 1 });
  txMessageCreate.mockResolvedValueOnce({ id: "msg-ask" }).mockResolvedValueOnce({ id: "msg-label" });
});

it("lands the ask as the buyer's own row, in their words and nothing else", async () => {
  await ask();

  const written = txMessageCreate.mock.calls[0][0].data;
  expect(written.senderType).toBe("user");
  expect(written.senderId).toBe("buyer-1");
  expect(written.kind).toBe("message");
  expect(written.conversationId).toBe("conv-1");
  expect(written.content).toBe(WORDS);
});

it("labels the reason in a sentence with no person in it and no instruction", async () => {
  await ask();

  const label = txMessageCreate.mock.calls[1][0].data;
  expect(label.senderType).toBe(SYSTEM_SENDER_TYPE);
  expect(label.senderId).toBe(SYSTEM_SENDER_ID);
  // orderRef is the last six characters, uppercased: the same reference the buyer's
  // pages show.
  expect(label.content).toContain("A help request was made on order #RDER-1");
  expect(label.content).toContain("(it arrived damaged)");
  // Neither reader is named, and neither is told to open anything: one of them is
  // already looking at the order, and the other is being handed a thread.
  expect(label.content).not.toMatch(/the buyer/i);
  expect(label.content).not.toMatch(/\byou\b/i);
  expect(label.content).not.toContain("Open the order");
});

it("puts the label after the words it labels, because the thread reads in order", async () => {
  await ask();

  const askAt = txMessageCreate.mock.calls[0][0].data.createdAt as Date;
  const labelAt = txMessageCreate.mock.calls[1][0].data.createdAt as Date;
  expect(askAt).toBeInstanceOf(Date);
  expect(labelAt.getTime()).toBeGreaterThan(askAt.getTime());
});

it("counts the badge for the seller only: the buyer is not told about their own message", async () => {
  await ask();

  const sides = (incrementUnseenCount as jest.Mock).mock.calls.map((call: any[]) => call[0]);
  expect(sides).toEqual(["seller", "seller"]);
  // Both sides get the frame, so a thread open on either screen shows the ask.
  const live = publishChatLive as jest.Mock;
  expect(live.mock.calls[0][0]).toEqual(["user_buyer-1", "seller_seller-1"]);
  expect(live).toHaveBeenCalledTimes(2);
});

it("logs the throw that stopped the thread, and does not call the shop sellerless", async () => {
  db.shops.findUnique.mockRejectedValueOnce(new Error("connection reset by peer"));

  const { res } = await ask();

  // The request is still the buyer's record of asking, so the answer is the same.
  expect(res.status).toHaveBeenCalledWith(201);
  expect(res.json.mock.calls[0][0].conversationId).toBeNull();
  const errors = logError.mock.calls.map((call: any[]) => String(call[0])).join("\n");
  expect(errors).toContain("the conversation lookup threw");
  expect(errors).toContain("connection reset by peer");
  // The line the strict variant exists to remove: one throw used to produce this
  // warning as well, naming a fact about the shops table the database never said.
  const warnings = logWarning.mock.calls.map((call: any[]) => String(call[0])).join("\n");
  expect(warnings).not.toContain("no seller row");
});

it("names the missing seller row when the shop really has none", async () => {
  db.shops.findUnique.mockResolvedValueOnce({ id: "shop-1", sellerId: null });

  const { res } = await ask();

  expect(res.status).toHaveBeenCalledWith(201);
  expect(res.json.mock.calls[0][0].conversationId).toBeNull();
  const warnings = logWarning.mock.calls.map((call: any[]) => String(call[0])).join("\n");
  expect(warnings).toContain("has no seller row");
  const errors = logError.mock.calls.map((call: any[]) => String(call[0])).join("\n");
  expect(errors).not.toContain("lookup threw");
});
