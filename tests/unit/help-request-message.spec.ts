// #1302: the seller's message about a help request.
//
// The route exists because a seller sometimes needs to ask a question - "can you
// send a photo?" - and the only writer of a chat line outside the two people typing
// was the answer, so a question had nowhere to go.
//
// What it must never do is behave like an answer. `answerHelpRequest` is the only
// writer of `sellerFirstReplyAt` and `handCaseBackAfterAnswer` the only thing that
// moves a case off awaiting_seller, and a message writes neither: asking a question
// is not answering one. That is the sentence the whole second half of this PR rests
// on, so the last case here reads the row back rather than trusting the prose.
//
// The controller is driven the way the other case specs drive it - against a mocked
// prisma, with the route's own request shape - because the interesting failures are
// refusals and a 404 that has to be a 404, and none of those live in the writer.
const messageCreate = jest.fn();
const helpUpdateMany = jest.fn();
const caseUpdateMany = jest.fn();
const findOrCreatePairConversation = jest.fn();

const prisma: any = {
  // The route writes outside a transaction, but the controller imports helpers that
  // take a client, so the mock answers both shapes.
  $transaction: jest.fn(async (fn: any) => fn(prisma)),
  shops: { findUnique: jest.fn() },
  help_requests: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: helpUpdateMany },
  order_cases: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    updateMany: caseUpdateMany,
  },
  case_events: { create: jest.fn() },
  message: { create: messageCreate },
  notifications: { create: jest.fn() },
  conversationGroup: { findFirst: jest.fn(), create: jest.fn() },
  participant: { createMany: jest.fn() },
};

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));
jest.mock("@packages/utils/pair-conversation", () => ({ findOrCreatePairConversation }));
jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: jest.fn().mockResolvedValue(true),
  unseenMessageKey: (a: string, b: string, c: string) => `${a}:${b}:${c}`,
}));
jest.mock("@packages/libs/redis/chat-live-bus", () => ({
  publishChatLive: jest.fn().mockResolvedValue(true),
}));
// No Redis in this spec: the real client dials 127.0.0.1:6379 and every call would
// wait out the command timeout.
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

import type { Request } from "express";

import {
  messageAboutHelpRequest,
  MESSAGE_MAX_CHARS,
} from "../../apps/order-service/src/controllers/order/cases";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// The controller is typed against Express's Request, so the spec builds one of those
// rather than an object that merely happens to work at runtime: a test whose input is
// not the type the controller receives is not driving the controller.
//
// What the handler reads off it is params.id, body.message and the seller the auth
// middleware attaches - and that last one it reads as `(req as any).seller`, because
// the seller is not part of Express's Request type anywhere in this repo. So the
// object carries exactly those three fields and is cast through the real type in this
// one place. If the cast ever hides a field the handler needs, the handler reads
// undefined and the case fails; there is no field here the route does not read.
const sellerReq = (over: Record<string, any> = {}): Request =>
  ({
    seller: { id: "seller-1" },
    params: { id: "req-1" },
    body: { message: "Can you send a photo of the box?" },
    ...over,
  }) as unknown as Request;

// The row as it is stored. A message must leave every field of it exactly as it was,
// which is why the fixture is mutable and read back rather than compared to itself.
const helpRequestRow = () => ({
  id: "req-1",
  orderId: "65f1a2b3c4d5e6f7a8b9c0d1",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "damaged",
  message: "The screen is cracked.",
  createdAt: new Date("2026-12-06T10:00:00.000Z"),
  caseUnlockedAt: new Date("2026-12-08T10:00:00.000Z"),
  sellerFirstReplyAt: null,
  status: "awaiting_seller",
});

let next: jest.Mock;
let row: ReturnType<typeof helpRequestRow>;

beforeEach(() => {
  jest.clearAllMocks();
  next = jest.fn();
  row = helpRequestRow();
  prisma.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  // The route scopes the read by shop, so the mock answers the row the query would
  // find: the test asserts the where clause carries the shop below.
  prisma.help_requests.findFirst.mockImplementation(async (args: any) =>
    args?.where?.shopId === "shop-1" && args?.where?.id === "req-1" ? row : null,
  );
  prisma.message.create.mockResolvedValue({ id: "msg-1" });
  findOrCreatePairConversation.mockResolvedValue({ conversation: { id: "conv-1" } });
});

it("writes the seller's message into the pair's thread, attributed to the seller", async () => {
  const res = makeRes();
  await messageAboutHelpRequest(sellerReq(), res, next);

  expect(next).not.toHaveBeenCalled();
  const written = messageCreate.mock.calls[0][0].data;
  expect(written.conversationId).toBe("conv-1");
  expect(written.content).toBe("Can you send a photo of the box?");
  // The seller's own row, in the seller's own words: this is the one line in the
  // thread that is a person typing, so it is attributed to them and is not a system
  // line.
  expect(written.senderId).toBe("seller-1");
  expect(written.senderType).toBe("seller");
  expect(written.kind).toBe("message");

  expect(res.status).toHaveBeenCalledWith(201);
  expect(res.json.mock.calls[0][0]).toMatchObject({ conversationId: "conv-1", messageId: "msg-1" });
});

it("leaves the row unanswered: no stamp, no case moved, nothing to read back as an answer", async () => {
  const res = makeRes();
  await messageAboutHelpRequest(sellerReq(), res, next);

  // The writers of an answer, both of them, are not called at all.
  expect(helpUpdateMany).not.toHaveBeenCalled();
  expect(caseUpdateMany).not.toHaveBeenCalled();
  // And the row the next reader would see still says what it said before.
  expect(row.sellerFirstReplyAt).toBeNull();
  expect(row.status).toBe("awaiting_seller");
  // The response carries no answer, so a client cannot read one out of it either.
  expect(res.json.mock.calls[0][0]).not.toHaveProperty("answered");
});

it("answers another seller's request as missing, not as forbidden", async () => {
  const res = makeRes();
  // The seller's own shop is shop-1; this request belongs to shop-2, so the scoped
  // read finds nothing.
  await messageAboutHelpRequest(sellerReq({ params: { id: "req-of-another-shop" } }), res, next);

  const where = prisma.help_requests.findFirst.mock.calls[0][0].where;
  expect(where.id).toBe("req-of-another-shop");
  // The shop is part of the query, not a check after it: that is what makes another
  // seller's request indistinguishable from one that does not exist.
  expect(where.shopId).toBe("shop-1");
  expect(res.status).toHaveBeenCalledWith(404);
  expect(res.json.mock.calls[0][0].message).toBe("Help request not found.");
  expect(messageCreate).not.toHaveBeenCalled();
});

it("refuses an empty message rather than writing a blank line", async () => {
  const res = makeRes();
  await messageAboutHelpRequest(sellerReq({ body: { message: "   " } }), res, next);

  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.json.mock.calls[0][0].message).toBe("Write a message before sending it.");
  expect(messageCreate).not.toHaveBeenCalled();
});

it("refuses a message over the limit instead of cutting it", async () => {
  const res = makeRes();
  const long = "a".repeat(MESSAGE_MAX_CHARS + 1);
  await messageAboutHelpRequest(sellerReq({ body: { message: long } }), res, next);

  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.json.mock.calls[0][0].message).toBe(
    `A message can be up to ${MESSAGE_MAX_CHARS} characters.`,
  );
  // Refused, not shortened: nothing was written, so nothing arrived shorter than the
  // seller sent it.
  expect(messageCreate).not.toHaveBeenCalled();
});

it("answers 409 only when the order really has no seller to talk to", async () => {
  const res = makeRes();
  // A shop row with no seller is the one state this 409 is for.
  prisma.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: null });

  await messageAboutHelpRequest(sellerReq(), res, next);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json.mock.calls[0][0].message).toBe("This order has no seller to talk to.");
  expect(messageCreate).not.toHaveBeenCalled();
});

it("treats a lookup that threw as a server condition, not as a missing seller", async () => {
  const res = makeRes();
  const failure = new Error("connection reset");
  findOrCreatePairConversation.mockRejectedValue(failure);

  await messageAboutHelpRequest(sellerReq(), res, next);

  // The failure reaches the error middleware, which answers 500. It must not become
  // a 409: that sentence would tell the seller this order has no seller, which is a
  // fact about the database being invented for them.
  expect(next).toHaveBeenCalledWith(failure);
  expect(res.status).not.toHaveBeenCalled();
  expect(messageCreate).not.toHaveBeenCalled();
});
