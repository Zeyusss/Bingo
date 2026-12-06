/**
 * Rows 152 and 194's sibling: chat live delivery and presence across replicas.
 *
 * This runs two real socket servers with separate socket maps against a real
 * Redis started by the test, and drives them with the real ws client. The bus is
 * not mocked: a frame that reaches the other server has genuinely gone out to
 * Redis and come back through a subscription.
 *
 * One process, not two OS processes: the two servers have their own socket maps
 * and their own listeners, which is the part of the bug that matters. Process
 * isolation adds nothing this cannot see.
 */
import http from "http";
import { spawn, spawnSync, ChildProcess } from "child_process";
import net from "net";
import { WebSocket } from "ws";

jest.mock("@packages/libs/kafka", () => ({
  kafka: { producer: () => ({ connect: jest.fn(), send: jest.fn() }) },
  kafkaEnabled: false,
}));

jest.mock("@packages/libs/auth/session-revocation", () => ({
  sessionsWereRevoked: async () => false,
}));

jest.mock("../../apps/chatting-service/src/socket-session", () => ({
  isSessionAlive: async () => true,
}));

jest.mock("@packages/middleware/verify-access-token", () => ({
  verifyAccessTokenWithDb: async (cookie?: string) => {
    const match = /token=([^;]+)/.exec(cookie ?? "");
    if (!match) throw new Error("no token");
    const [id, role] = match[1].split(":");
    return { id, role, exp: Math.floor(Date.now() / 1000) + 900 };
  },
}));

// u1 and u2 are in one conversation; u9 is in another and must never hear
// anything about them.
const CONVERSATIONS: Record<string, string[]> = { u1: ["c1"], u2: ["c1"], u9: ["c9"], s1: ["c1"] };
const MEMBERS: Record<string, Array<{ userId: string | null; sellerId: string | null }>> = {
  c1: [
    { userId: "u1", sellerId: null },
    { userId: "u2", sellerId: null },
  ],
  c9: [{ userId: "u9", sellerId: null }],
};

const participants = jest.fn(async (args: any) => {
  const where = args?.where ?? {};
  if (where.userId) return (CONVERSATIONS[where.userId] ?? []).map((id) => ({ conversationId: id }));
  if (where.sellerId) return (CONVERSATIONS[where.sellerId] ?? []).map((id) => ({ conversationId: id }));
  if (where.conversationId?.in) {
    return where.conversationId.in.flatMap((id: string) => MEMBERS[id] ?? []);
  }
  return [];
});

// A real 24-hex id, because the delete route validates the shape before it reads
// anything.
const DELETED_MESSAGE_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const storedMessage = jest.fn(async (args: any) => ({
  id: "m1",
  ...args.data,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    participant: {
      findMany: (args: any) => participants(args),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    conversationGroup: {
      findUnique: jest.fn(async (args: any) => ({
        id: args?.where?.id,
        // The seller in this thread is s1 and the buyer is u1, which is also the
        // pairing the delivery test sends across.
        participantIds: ["s1", "u1"],
      })),
    },
    message: {
      create: (args: any) => storedMessage(args),
      findMany: jest.fn().mockResolvedValue([]),
      // Row 382: the delete path reads the row it is taking back and marks it
      // deleted. The sender is the buyer in the conversation below.
      findUnique: jest.fn(async () => ({
        id: DELETED_MESSAGE_ID,
        conversationId: "c1",
        senderId: "u1",
        senderType: "user",
        createdAt: new Date("2026-12-06T09:00:00.000Z"),
        deletedAt: null,
      })),
      update: jest.fn(async () => ({})),
    },
  },
}));

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, () => {
      const { port } = probe.address() as any;
      probe.close(() => resolve(port));
    });
  });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check: () => boolean, timeoutMs = 5000) => {
  const started = Date.now();
  while (!check() && Date.now() - started < timeoutMs) await wait(25);
};

// The spec starts its own server, so it needs a redis-server it can find. CI
// installs one; a developer's machine may have it on PATH or point at a build.
// A missing binary is a hard failure with a message that says what to do - a
// suite that quietly skips itself is how the live-bus guarantee stops being
// tested at all.
const findRedis = (): string => {
  const candidates = [
    process.env.REDIS_TEST_BIN,
    ...(process.env.PATH ?? "")
      .split(":")
      .filter(Boolean)
      .map((dir) => `${dir}/redis-server`),
    "/tmp/redis-7.2.5/src/redis-server",
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { stdio: "ignore" });
    if (!probe.error && probe.status === 0) return candidate;
  }
  throw new Error(
    "No redis-server found: this spec needs a real Redis to show a frame crossing between two socket servers. Install redis-server, or set REDIS_TEST_BIN to the binary.",
  );
};

let redisProcess: ChildProcess;
let redisPort: number;
let redisUrl: string;
const servers: http.Server[] = [];
const ports: number[] = [];
let chat: any;
let redisClient: any;

type Frame = { type: string; payload: any };

const opened: WebSocket[] = [];

const open = (port: number, token: string) =>
  new Promise<{ ws: WebSocket; frames: Frame[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { cookie: `token=${token}` } });
    const frames: Frame[] = [];
    opened.push(ws);
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    ws.on("open", () => resolve({ ws, frames }));
    ws.on("error", reject);
  });

beforeAll(async () => {
  redisPort = await freePort();
  redisUrl = `redis://127.0.0.1:${redisPort}`;
  redisProcess = spawn(
    findRedis(),
    ["--port", String(redisPort), "--save", "", "--appendonly", "no"],
    { stdio: "ignore" },
  );
  // The modules read the URL when they are first required, so the environment
  // is set before the require rather than at the top of the file.
  process.env.REDIS_DATABASE_URL = redisUrl;
  process.env.CHAT_BUS_NAMESPACE = "test-bus";
  process.env.CORS_ORIGINS = "https://shop.example";

  chat = require("../../apps/chatting-service/src/websocket");
  const redis = require("@packages/libs/redis").default;
  redisClient = redis;
  await redis.connect();
  await waitFor(() => redis.status === "ready", 5000);

  for (let i = 0; i < 2; i += 1) {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    await chat.createWebSocketServer(server);
    servers.push(server);
    ports.push((server.address() as any).port);
  }
  // Let both subscribers finish subscribing before anything is published.
  await waitFor(() => chat.liveBusActive?.() !== false, 3000);
  await wait(300);
}, 30000);

afterAll(async () => {
  chat?.closeChatSockets();
  for (const server of servers) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  // The bus subscriber is a second connection; it has to go or jest waits on it.
  await wait(300);
  try {
    await redisClient?.quit();
  } catch {
    redisClient?.disconnect?.();
  }
  await wait(100);
  redisProcess?.kill("SIGKILL");
}, 30000);

beforeEach(() => {
  participants.mockClear();
});

// A failed assertion must not leave a socket holding a presence lease for the
// next test: the lease is what those tests are about.
afterEach(async () => {
  for (const ws of opened.splice(0)) {
    try {
      ws.close();
    } catch {
      // already gone
    }
  }
  await wait(250);
});

it("delivers a message to a receiver connected to the other replica", async () => {
  const sender = await open(ports[0], "s1:seller");
  const receiver = await open(ports[1], "u1:user");
  const unrelated = await open(ports[1], "u9:user");
  await wait(300);

  sender.ws.send(
    JSON.stringify({
      fromUserId: "s1",
      toUserId: "u1",
      conversationId: "c1",
      messageBody: "are you there?",
      senderType: "user",
      clientMessageId: "temp-1",
    }),
  );

  await waitFor(
    () =>
      receiver.frames.some((f) => f.type === "NEW_MESSAGE") &&
      receiver.frames.some((f) => f.type === "UNSEEN_COUNT_UPDATE") &&
      sender.frames.some((f) => f.type === "NEW_MESSAGE"),
    5000,
  );

  const delivered = receiver.frames.filter((f) => f.type === "NEW_MESSAGE");
  // One frame, once: the publisher's own subscription is what brings it back,
  // so a local send as well would double it.
  expect(delivered).toHaveLength(1);
  expect(delivered[0].payload.content).toBe("are you there?");
  expect(delivered[0].payload.conversationId).toBe("c1");
  // The badge count rides with it.
  expect(receiver.frames.some((f) => f.type === "UNSEEN_COUNT_UPDATE")).toBe(true);
  // The sender's own echo comes back through the same bus.
  expect(sender.frames.some((f) => f.type === "NEW_MESSAGE" && f.payload.clientMessageId === "temp-1")).toBe(true);
  // And nobody else hears about it.
  expect(unrelated.frames).toEqual([]);
}, 20000);

// Row 382: the deletion used to be pushed through a sender the socket server was
// supposed to register and never did, so it reached no socket at all - and a
// process-local sender would still have missed the other replica. The frame now
// goes out on the same bus the messages do, so both sides hear it wherever they
// are connected. Nothing in this test registers a sender.
it("tells both sides a message was taken back, across replicas", async () => {
  const buyer = await open(ports[0], "u1:user");
  const seller = await open(ports[1], "s1:seller");
  await wait(300);

  const bus = require("../../apps/chatting-service/src/live-bus");
  const publishSpy = jest.spyOn(bus, "publishLive");
  const { deleteMessage } = require("../../apps/chatting-service/src/controllers/chatting");
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await deleteMessage(
    // role: the delete guard picks the identity by the surface the request acts
    // on, which isAuthenticated sets from the primary token. A request without
    // one is not a request production can produce.
    { params: { messageId: DELETED_MESSAGE_ID }, role: "user", user: { id: "u1" } } as any,
    res,
    jest.fn(),
  );
  // The frame really left through Redis rather than being written to the
  // process's own socket maps: both servers here share one process, so a
  // process-local delivery would reach them too and pass the assertions below.
  expect(publishSpy).toHaveBeenCalled();
  publishSpy.mockRestore();

  await waitFor(
    () =>
      buyer.frames.some((f) => f.type === "MESSAGE_DELETED") &&
      seller.frames.some((f) => f.type === "MESSAGE_DELETED"),
    5000,
  );

  const toBuyer = buyer.frames.filter((f) => f.type === "MESSAGE_DELETED");
  const toSeller = seller.frames.filter((f) => f.type === "MESSAGE_DELETED");
  // Once each: the publisher's own subscription brings the frame back, so a
  // local send as well would deliver it twice.
  expect(toBuyer).toHaveLength(1);
  expect(toSeller).toHaveLength(1);
  expect(toSeller[0].payload).toEqual({ conversationId: "c1", messageId: DELETED_MESSAGE_ID });
  expect(res.status).toHaveBeenCalledWith(200);
}, 20000);

it("says nothing about anyone being offline", async () => {
  const logged: string[] = [];
  const spy = jest.spyOn(console, "log").mockImplementation((line: any) => {
    logged.push(String(line));
  });
  const sender = await open(ports[0], "s1:seller");
  await wait(200);
  sender.ws.send(
    JSON.stringify({
      fromUserId: "s1",
      toUserId: "u1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
    }),
  );
  await wait(600);
  spy.mockRestore();

  // The old line came from reading this process's own socket map, which cannot
  // see the other replica, so it called an online person offline.
  expect(logged.some((line) => /offline\. Message queued/i.test(line))).toBe(false);
}, 20000);

it("keeps a person online while another replica still holds a tab", async () => {
  const partner = await open(ports[0], "u2:user");
  const tabA = await open(ports[0], "u1:user");
  const tabB = await open(ports[1], "u1:user");
  await waitFor(() => partner.frames.filter((f) => f.type === "USER_ONLINE_STATUS").length >= 1, 5000);
  const afterFirst = partner.frames.filter((f) => f.type === "USER_ONLINE_STATUS").length;

  tabA.ws.close();
  await wait(600);

  // Still online on the other replica, so the partner is told nothing.
  expect(partner.frames.filter((f) => f.type === "USER_ONLINE_STATUS")).toHaveLength(afterFirst);

  tabB.ws.close();
  await waitFor(
    () => partner.frames.some((f) => f.type === "USER_ONLINE_STATUS" && f.payload.isOnline === false),
    5000,
  );

  const statuses = partner.frames.filter((f) => f.type === "USER_ONLINE_STATUS");
  // One online when the account first had a socket, one offline when the last
  // one went: two tabs on two replicas are still one person.
  expect(statuses.filter((f) => f.payload.isOnline === true)).toHaveLength(1);
  expect(statuses.filter((f) => f.payload.isOnline === false)).toHaveLength(1);


}, 20000);

it("announces offline when a socket closes after its own lease lapsed", async () => {
  const partner = await open(ports[1], "u1:user");
  const tab = await open(ports[0], "u2:user");
  await waitFor(
    () =>
      partner.frames.some(
        (f) => f.type === "USER_ONLINE_STATUS" && f.payload.userId === "u2" && f.payload.isOnline === true,
      ),
    5000,
  );

  // Stand in for a replica that stopped refreshing past the TTL - a stall, or a
  // Redis outage longer than the lease. When this socket closes, the script's
  // prune empties the set before it counts, so a size-only rule announces
  // nothing at all: the account is offline and no peer is ever told.
  const members = (await redisClient.zrange("presence:user:u2", 0, "-1")) as string[];
  expect(members.length).toBeGreaterThan(0);
  for (const member of members) {
    await redisClient.zadd("presence:user:u2", Date.now() - 1000, member);
  }

  tab.ws.close();
  await waitFor(
    () =>
      partner.frames.some(
        (f) => f.type === "USER_ONLINE_STATUS" && f.payload.userId === "u2" && f.payload.isOnline === false,
      ),
    5000,
  );

  const offline = partner.frames.filter(
    (f) => f.type === "USER_ONLINE_STATUS" && f.payload.userId === "u2" && f.payload.isOnline === false,
  );
  expect(offline).toHaveLength(1);
  // The release took the account out of the active index, so the reaper cannot
  // claim it and announce the same person a second time.
  expect(await redisClient.zscore("presence:active", "user:u2")).toBeNull();
  const presence = require("../../apps/chatting-service/src/presence-lease");
  expect(await presence.reapLapsed()).toEqual([]);
}, 20000);

it("does not announce offline for a lease nobody acquired", async () => {
  const presence = require("../../apps/chatting-service/src/presence-lease");
  // A close that arrives for a lease this replica never took, or one that lapsed
  // and was already announced: the set is empty and the index has no entry, so
  // there is nobody to tell anything. Without that guard every stray release
  // would send an offline frame for an account that was never announced online.
  const transition = await presence.releaseLease("user", "u6", "replica-a:never-acquired");
  expect(transition.after).toBe(0);
  expect(transition.wentOffline).toBe(false);
}, 20000);

it("reports an account online while a lease is live on either replica", async () => {
  const presence = require("../../apps/chatting-service/src/presence-lease");
  await presence.acquireLease("user", "u7", "replica-a:1");
  await presence.acquireLease("user", "u7", "replica-b:2");
  expect(await presence.isIdentityOnline("user", "u7")).toBe(true);

  await presence.releaseLease("user", "u7", "replica-a:1");
  // The other replica still holds it.
  expect(await presence.isIdentityOnline("user", "u7")).toBe(true);

  await presence.releaseLease("user", "u7", "replica-b:2");
  expect(await presence.isIdentityOnline("user", "u7")).toBe(false);
}, 20000);

it("claims a lapsed lease once, so only one replica announces the crash", async () => {
  const presence = require("../../apps/chatting-service/src/presence-lease");
  await presence.acquireLease("user", "u8", "replica-a:9");

  // Stand in for a replica killed without closing its sockets: the lease stops
  // being refreshed, and the expiry passes.
  await redisClient.zadd("presence:user:u8", Date.now() - 1, "replica-a:9");
  // The index holds when the account's last lease lapses; both have to be past
  // for this to be a replica that died.
  await redisClient.zadd("presence:active", Date.now() - 1, "user:u8");

  const first = await presence.reapLapsed();
  const second = await presence.reapLapsed();

  expect(first).toEqual([{ role: "user", id: "u8" }]);
  // The transition was claimed by the first caller, so a second replica's
  // reaper does not announce the same person again.
  expect(second).toEqual([]);
}, 20000);
