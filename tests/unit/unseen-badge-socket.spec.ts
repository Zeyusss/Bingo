/**
 * Row 121: the badge is a Redis set with one member per unseen message, and the
 * socket is the only thing that clears it now. The unit specs pin the helpers;
 * this one pins the socket branch itself, because that is where the bug lived:
 * put a whole-conversation clear back at the MARK_AS_SEEN handler and every
 * helper spec stays green.
 *
 * Boots the real socket server with the real ws client, the way
 * chat-presence-fanout.spec.ts does, and drives MARK_AS_SEEN frames through it.
 */
import http from "http";
import { WebSocket } from "ws";

const redisClient = {
  set: jest.fn().mockResolvedValue("OK"),
  expire: jest.fn().mockResolvedValue(1),
  del: jest.fn().mockResolvedValue(1),
  get: jest.fn().mockResolvedValue(null),
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: redisClient,
}));

jest.mock("@packages/libs/kafka", () => ({
  kafka: { producer: () => ({ connect: jest.fn(), send: jest.fn() }) },
  kafkaEnabled: false,
}));

const messageRedis = {
  // Defined even though the real module no longer exports it: this is the call
  // that must not come back, and a named assertion is easier to read than a
  // TypeError.
  clearUnseenCount: jest.fn(),
  clearSeenMessages: jest.fn(),
  getUnseenCount: jest.fn().mockResolvedValue(0),
  incrementUnseenCount: jest.fn(),
  unseenMessageKey: jest.fn(),
};

jest.mock("@packages/libs/redis/message.redis", () => messageRedis);

jest.mock("@packages/libs/auth/session-revocation", () => ({
  sessionsWereRevoked: async () => false,
}));

jest.mock("../../apps/chatting-service/src/socket-session", () => ({
  isSessionAlive: async () => true,
}));

// cookie "token=u1:user" -> { id: "u1", role: "user" }
jest.mock("@packages/middleware/verify-access-token", () => ({
  verifyAccessTokenWithDb: async (cookie?: string) => {
    const match = /token=([^;]+)/.exec(cookie ?? "");
    if (!match) throw new Error("no token");
    const [id, role] = match[1].split(":");
    return { id, role, exp: Math.floor(Date.now() / 1000) + 900 };
  },
}));

// One thread per buyer, with the partner they are talking to.
const THREADS: Record<string, { id: string; participantIds: string[] }> = {
  c1: { id: "c1", participantIds: ["u1", "u2", "s1"] },
  c2: { id: "c2", participantIds: ["u2", "u3"] },
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    participant: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    conversationGroup: {
      findUnique: jest.fn(async (args: any) => THREADS[args?.where?.id] ?? null),
    },
    message: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import { createWebSocketServer } from "../../apps/chatting-service/src/websocket";

const open = (port: number, token: string) =>
  new Promise<{ ws: WebSocket; frames: any[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { cookie: `token=${token}` } });
    const frames: any[] = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    ws.on("open", () => resolve({ ws, frames }));
    ws.on("error", reject);
  });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const markSeen = (ws: WebSocket, frame: Record<string, unknown>) =>
  ws.send(JSON.stringify({ type: "MARK_AS_SEEN", ...frame }));

let server: http.Server;
let port: number;
let warn: jest.SpyInstance;

beforeAll(async () => {
  process.env.CORS_ORIGINS = "https://shop.example";
  server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  await createWebSocketServer(server);
  port = (server.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
  warn = jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

it("clears exactly the messages the frame names, on the receiver's set", async () => {
  const buyer = await open(port, "u1:user");
  await wait(100);

  markSeen(buyer.ws, {
    conversationId: "c1",
    seenMessageKeys: [
      "seller:s1:2026-12-06T09:00:00.000Z",
      "seller:s1:2026-12-06T09:01:00.000Z",
    ],
  });
  await wait(200);

  expect(messageRedis.clearSeenMessages).toHaveBeenCalledTimes(1);
  expect(messageRedis.clearSeenMessages).toHaveBeenCalledWith("user", "c1", [
    "seller:s1:2026-12-06T09:00:00.000Z",
    "seller:s1:2026-12-06T09:01:00.000Z",
  ]);
  // The row itself: no whole-conversation clear, from either direction.
  expect(messageRedis.clearUnseenCount).not.toHaveBeenCalled();
  expect(redisClient.del).not.toHaveBeenCalled();

  buyer.ws.close();
  await wait(100);
});

it("clears nothing, and says so once, when the frame names no messages", async () => {
  const buyer = await open(port, "u1:user");
  await wait(100);

  markSeen(buyer.ws, { conversationId: "c1" });
  await wait(200);
  markSeen(buyer.ws, { conversationId: "c1" });
  await wait(200);

  expect(messageRedis.clearSeenMessages).not.toHaveBeenCalled();
  expect(messageRedis.clearUnseenCount).not.toHaveBeenCalled();
  expect(redisClient.del).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0][0])).toContain("c1");

  buyer.ws.close();
  await wait(100);

  // A reconnect is a new socket, and it must not log the same thing again: the
  // trace is once per user and conversation for the process, not per socket.
  const again = await open(port, "u1:user");
  await wait(100);
  markSeen(again.ws, { conversationId: "c1" });
  await wait(200);
  expect(warn).toHaveBeenCalledTimes(1);

  again.ws.close();
  await wait(100);
});

it("clears at most the capped number of keys and says it truncated", async () => {
  const buyer = await open(port, "u2:user");
  await wait(100);

  const keys = Array.from({ length: 600 }, (_, i) => `seller:s1:2026-12-06T09:00:${i}.000Z`);
  markSeen(buyer.ws, { conversationId: "c2", seenMessageKeys: keys });
  await wait(300);

  expect(messageRedis.clearSeenMessages).toHaveBeenCalledTimes(1);
  const [, conversationId, sent] = messageRedis.clearSeenMessages.mock.calls[0];
  expect(conversationId).toBe("c2");
  expect(sent).toHaveLength(500);
  expect(sent[0]).toBe(keys[0]);
  expect(sent[499]).toBe(keys[499]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0][0])).toContain("600");

  buyer.ws.close();
  await wait(100);
});

// Row 386: the badge clear had the send's budget, and over the limit it was
// dropped in silence - so a reader who scrolled a long thread lost the clears
// and then had a real message refused as "sending too fast".
it("does not spend the send budget: a message still sends after a long scroll of clears", async () => {
  const buyer = await open(port, "u1:user");
  await wait(100);

  // Far more clears than the 30-a-minute send allowance.
  for (let index = 0; index < 40; index++) {
    markSeen(buyer.ws, {
      conversationId: "c1",
      seenMessageKeys: ["seller:s1:2026-12-06T09:00:00.000Z"],
    });
  }
  await wait(400);

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
      clientMessageId: "temp-scroll",
    }),
  );
  await wait(400);

  const rateLimited = buyer.frames.filter(
    (frame) => frame.type === "ERROR" && frame.payload?.code === "rate_limited",
  );
  expect(rateLimited).toHaveLength(0);
  // The send went through: the sender's own echo is the proof it was stored and
  // announced rather than refused.
  expect(buyer.frames.filter((frame) => frame.type === "NEW_MESSAGE")).toHaveLength(1);

  buyer.ws.close();
  await wait(100);
});

it("answers a badge clear it refuses, instead of dropping it in silence", async () => {
  const buyer = await open(port, "u1:user");
  await wait(100);

  for (let index = 0; index < 121; index++) {
    markSeen(buyer.ws, {
      conversationId: "c1",
      seenMessageKeys: ["seller:s1:2026-12-06T09:00:00.000Z"],
    });
  }
  await wait(600);

  const refused = buyer.frames.filter((frame) => frame.type === "SEEN_NOT_CLEARED");
  expect(refused).toHaveLength(1);
  expect(refused[0].payload).toMatchObject({ conversationId: "c1", code: "rate_limited" });
  // The first 120 cleared; the 121st was answered and did not.
  expect(messageRedis.clearSeenMessages).toHaveBeenCalledTimes(120);

  buyer.ws.close();
  await wait(100);
});

// The constant and the counter together: 120 is the clear's limit, and it is
// not the send's. Thirty sends spend the send allowance first, so this case also
// proves the two budgets are separate - and it is the only case that would fail
// if SEEN_RATE_LIMIT were quietly lowered, which the earlier refusal case would
// not catch (it never reaches a send at all).
it("refuses the 121st clear inside a minute, after the send allowance is spent", async () => {
  const buyer = await open(port, "u1:user");
  await wait(100);

  for (let index = 0; index < 30; index++) {
    buyer.ws.send(
      JSON.stringify({
        toUserId: "s1",
        conversationId: "c1",
        messageBody: `message ${index}`,
        senderType: "user",
        clientMessageId: `temp-${index}`,
      }),
    );
  }
  await wait(400);

  for (let index = 0; index < 121; index++) {
    markSeen(buyer.ws, {
      conversationId: "c1",
      seenMessageKeys: ["seller:s1:2026-12-06T09:00:00.000Z"],
    });
  }
  await wait(800);

  // The send allowance is spent, and the clears were still served: 120 of them.
  expect(messageRedis.clearSeenMessages).toHaveBeenCalledTimes(120);
  const refused = buyer.frames.filter((frame) => frame.type === "SEEN_NOT_CLEARED");
  expect(refused).toHaveLength(1);
  expect(refused[0].payload).toMatchObject({
    conversationId: "c1",
    code: "rate_limited",
    message: "The badge could not be cleared just now; it is left as it was.",
  });
  // And nothing about that refusal took a message off the screen.
  expect(
    buyer.frames.filter((frame) => frame.type === "ERROR" && frame.payload?.code === "rate_limited"),
  ).toHaveLength(0);

  buyer.ws.close();
  await wait(100);
});
