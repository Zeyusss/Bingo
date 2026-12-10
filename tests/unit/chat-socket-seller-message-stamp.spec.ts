// The seller's message names the buyer's waiting case, on the live path.
//
// The consumer stamps the row it stored itself, and that is the path the stamp
// was first written for. But on the live path the socket has already stored the
// row, so the consumer's insert is answered by the unique index and it never
// stamps - and with Kafka off the consumer never runs at all. The socket's stamp
// is therefore the one that fires in production, which is why it is pinned here
// by driving the real socket server with a real client rather than by calling the
// module: delete the block in websocket.ts and this file is the only thing that
// notices.
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { WebSocket } from "ws";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    conversationGroup: { findUnique: jest.fn() },
    message: { create: jest.fn(), findFirst: jest.fn() },
    participant: { updateMany: jest.fn(async () => ({ count: 1 })) },
    shops: { findUnique: jest.fn() },
    order_cases: { findMany: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    set: jest.fn(async () => "OK"),
    get: jest.fn(async () => null),
    expire: jest.fn(async () => 1),
    del: jest.fn(async () => 1),
  },
}));
jest.mock("@packages/libs/kafka", () => {
  const producer = { connect: jest.fn(async () => undefined), send: jest.fn(async () => undefined) };
  return { __esModule: true, kafkaEnabled: false, kafka: { producer: () => producer } };
});
jest.mock("@packages/middleware/verify-access-token", () => ({
  __esModule: true,
  verifyAccessTokenWithDb: jest.fn(async (cookie: string) => {
    const now = Math.floor(Date.now() / 1000);
    if (cookie === "buyer") return { id: "u1", role: "user", exp: now + 600, iat: now };
    if (cookie === "seller") return { id: "s1", role: "seller", exp: now + 600, iat: now };
    throw new Error("Unauthorized");
  }),
}));
jest.mock("@packages/libs/auth/session-revocation", () => ({
  __esModule: true,
  sessionsWereRevoked: jest.fn(async () => false),
}));
jest.mock("@packages/libs/redis/message.redis", () => ({
  __esModule: true,
  incrementUnseenCount: jest.fn(async () => true),
  getUnseenCount: jest.fn(async () => 1),
  clearUnseenCount: jest.fn(async () => undefined),
  unseenMessageKey: (senderType: string, senderId: string, createdAt: string) =>
    `${senderType}:${senderId}:${createdAt}`,
}));

import prisma from "@packages/libs/prisma";
import { createWebSocketServer } from "../../apps/chatting-service/src/websocket";

const db = prisma as any;

// The pair, exactly as findOrCreatePairConversation writes it: the buyer and the
// seller's own user id, and nothing else.
const conversation = { id: "c1", participantIds: ["u1", "s1"] };

let server: Server;
let port = 0;
let openSockets: WebSocket[] = [];

const waitUntil = async (condition: () => boolean, timeoutMs = 3000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return condition();
};

const connect = (cookie: "buyer" | "seller") =>
  new Promise<{ ws: WebSocket; frames: any[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { cookie } });
    const frames: any[] = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    ws.on("error", reject);
    ws.on("open", () => {
      openSockets.push(ws);
      resolve({ ws, frames });
    });
  });

beforeEach(async () => {
  jest.clearAllMocks();
  db.conversationGroup.findUnique.mockResolvedValue(conversation);
  db.message.create.mockResolvedValue({ id: "m1" });
  db.message.findFirst.mockResolvedValue(undefined);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.order_cases.findMany.mockResolvedValue([{ id: "case-1" }]);
  db.order_cases.updateMany.mockResolvedValue({ count: 1 });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);

  server = createServer();
  await createWebSocketServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  openSockets.forEach((ws) => ws.close());
  openSockets = [];
  await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  jest.restoreAllMocks();
});

it("stamps the buyer's one waiting case when the seller writes through the socket", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");

  seller.ws.send(
    JSON.stringify({
      toUserId: "u1",
      conversationId: "c1",
      messageBody: "which size did it arrive in?",
      senderType: "seller",
      clientMessageId: "temp-1",
    }),
  );

  await waitUntil(() => db.order_cases.updateMany.mock.calls.length > 0);

  // The buyer is the conversation's other participant and the shop is the
  // seller's own, both read from the message rather than from a case.
  expect(db.conversationGroup.findUnique).toHaveBeenCalledWith({
    where: { id: "c1" },
    select: { participantIds: true, isGroup: true },
  });
  expect(db.shops.findUnique).toHaveBeenCalledWith({ where: { sellerId: "s1" }, select: { id: true } });
  expect(db.order_cases.findMany.mock.calls[0][0].where).toMatchObject({
    userId: "u1",
    shopId: "shop-1",
    status: "awaiting_seller",
  });
  const write = db.order_cases.updateMany.mock.calls[0][0];
  expect(write.where.id).toBe("case-1");
  // One field, and it is not the answer: the case stays where it is.
  expect(Object.keys(write.data)).toEqual(["sellerMessagedAt"]);
  expect(write.data.sellerMessagedAt).toBeInstanceOf(Date);

  // The message itself still went out to the buyer while all that happened.
  await waitUntil(() => buyer.frames.some((frame) => frame.type === "NEW_MESSAGE"));
  expect(buyer.frames.some((frame) => frame.type === "NEW_MESSAGE")).toBe(true);
});

it("stamps nothing for a buyer's message", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "it is the large one",
      senderType: "user",
      clientMessageId: "temp-1",
    }),
  );

  await waitUntil(() => seller.frames.some((frame) => frame.type === "NEW_MESSAGE"));

  expect(db.message.create).toHaveBeenCalled();
  expect(db.order_cases.findMany).not.toHaveBeenCalled();
  expect(db.order_cases.updateMany).not.toHaveBeenCalled();
});

it("delivers the message when the stamp itself fails", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  db.order_cases.findMany.mockRejectedValue(new Error("mongo is down"));

  seller.ws.send(
    JSON.stringify({
      toUserId: "u1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "seller",
      clientMessageId: "temp-1",
    }),
  );

  // A case that could not be named is not a lost message: the row is stored and
  // the buyer hears about it.
  await waitUntil(() => buyer.frames.some((frame) => frame.type === "NEW_MESSAGE"));
  expect(db.message.create).toHaveBeenCalled();
  expect(buyer.frames.some((frame) => frame.type === "NEW_MESSAGE")).toBe(true);
  // And the sender is not told it failed.
  expect(
    ofType(seller.frames, "MESSAGE_REJECTED").length,
  ).toBe(0);
});

const ofType = (frames: any[], type: string) => frames.filter((frame) => frame.type === type);
