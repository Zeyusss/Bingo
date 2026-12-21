/**
 * Row 44: a socket learned when any other account came online or went offline.
 *
 * The connect handler iterated every connected socket and skipped only the
 * registering user's own key; the close handler iterated all of them with no
 * filter at all. Neither consulted the conversation, so any logged-in account
 * holding a socket learned about every other account's presence, with the raw
 * user id in the payload - and each presence change cost one frame per
 * connected socket.
 *
 * This boots the real socket server with the real ws client and three sockets,
 * the way the security reviewer reproduced it.
 */
import http from "http";
import { WebSocket } from "ws";

// Presence is a lease per socket now: one member of a per-account set, and the
// account is online while the set has an unexpired member. This fake answers the
// same contract as the real script - [count before, count after, was the identity
// active] - and the real script itself runs against a real Redis in
// chat-bus-presence.spec.ts.
const leaseSets = new Map<string, Set<string>>();
const activeIndex = new Set<string>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    set: jest.fn().mockResolvedValue("OK"),
    expire: jest.fn().mockResolvedValue(1),
    del: jest.fn().mockResolvedValue(1),
    get: jest.fn().mockResolvedValue(null),
    time: jest.fn(async () => [Math.floor(Date.now() / 1000), 0]),
    eval: jest.fn(
      async (
        _script: string,
        _keys: number,
        key: string,
        _index: string,
        op: string,
        member: string,
        _ttl: string,
        identity: string,
      ) => {
        const set = leaseSets.get(key) ?? new Set<string>();
        leaseSets.set(key, set);
        // Read before the write, as the real script does: the write can take the
        // identity out of the index, and that index is the record of what peers know.
        const wasActive = activeIndex.has(identity) ? 1 : 0;
        const before = set.size;
        if (op === "remove") set.delete(member);
        else set.add(member);
        if (set.size > 0) activeIndex.add(identity);
        else activeIndex.delete(identity);
        return [before, set.size, wasActive];
      },
    ),
  },
}));

jest.mock("@packages/libs/kafka", () => ({
  kafka: { producer: () => ({ connect: jest.fn(), send: jest.fn() }) },
  kafkaEnabled: false,
}));

jest.mock("@packages/libs/redis/message.redis", () => ({
  clearUnseenCount: jest.fn(),
  getUnseenCount: jest.fn(),
  incrementUnseenCount: jest.fn(),
  unseenMessageKey: jest.fn(),
}));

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

// u1 talks to u2 in conversation c1. u9 is in c9 with u8 and has nothing to do
// with u1.
const CONVERSATIONS: Record<string, string[]> = { u1: ["c1"], u2: ["c1"], u9: ["c9"] };
const MEMBERS: Record<string, Array<{ userId: string | null; sellerId: string | null }>> = {
  c1: [
    { userId: "u1", sellerId: null },
    { userId: "u2", sellerId: null },
  ],
  c9: [
    { userId: "u9", sellerId: null },
    { userId: "u8", sellerId: null },
  ],
};

const findMany = jest.fn(async (args: any) => {
  const where = args?.where ?? {};
  if (where.userId) {
    return (CONVERSATIONS[where.userId] ?? []).map((conversationId) => ({ conversationId }));
  }
  if (where.sellerId) {
    return (CONVERSATIONS[where.sellerId] ?? []).map((conversationId) => ({ conversationId }));
  }
  if (where.conversationId?.in) {
    return where.conversationId.in.flatMap((id: string) => MEMBERS[id] ?? []);
  }
  return [];
});

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    participant: {
      findMany: (args: any) => findMany(args),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    conversationGroup: { findUnique: jest.fn().mockResolvedValue(null) },
    message: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import prisma from "@packages/libs/prisma";
import { guardSharedDouble } from "../helpers/shared-double-guard";
import { createWebSocketServer } from "../../apps/chatting-service/src/websocket";

type Frame = { type: string; payload: { userId: string; isOnline: boolean } };

const open = (port: number, token: string) =>
  new Promise<{ ws: WebSocket; frames: Frame[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { cookie: `token=${token}` } });
    const frames: Frame[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    ws.on("open", () => resolve({ ws, frames }));
    ws.on("error", reject);
  });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: http.Server;
let port: number;

// The mocked client is created once at module load, so its members outlive a case; this file's
// beforeEach clears the presence maps but installs no answers, so nothing here is put back. Watched:
// the four members a case could arm. participant.findMany is not watched: it is a plain wrapper
// around a local fixture function, not a double a case can install an answer on.
guardSharedDouble("chat-presence-fanout client", prisma as any, [
  "participant.updateMany",
  "conversationGroup.findUnique",
  "message.create",
  "message.findMany",
]);

beforeEach(() => {
  leaseSets.clear();
  activeIndex.clear();
});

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

it("tells a conversation partner about presence, and an unrelated account nothing", async () => {
  const u2 = await open(port, "u2:user");
  const u9 = await open(port, "u9:user");
  const u1 = await open(port, "u1:user");
  await wait(200);

  u1.ws.close();
  await wait(300);

  // The frame shape is the contract the two inboxes read, so it must not change.
  expect(u2.frames).toEqual([
    { type: "USER_ONLINE_STATUS", payload: { userId: "u1", isOnline: true } },
    { type: "USER_ONLINE_STATUS", payload: { userId: "u1", isOnline: false } },
  ]);
  // u9 has no conversation with u1 and must hear nothing at all.
  expect(u9.frames).toEqual([]);

  u2.ws.close();
  u9.ws.close();
  await wait(100);
});
