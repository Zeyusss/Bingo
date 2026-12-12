/**
 * Row 493, measured on a live stack: does a buyer with an open socket learn that
 * the seller answered their help request?
 *
 * The answer is written into the pair's conversation by the order service, in the
 * same transaction as the stamp. The control message below goes through the chat
 * socket, which is what proves the socket, the Redis live bus and the buyer's
 * subscription all work in this process - so a frame that does not arrive after
 * that is a frame nobody sent.
 */
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { WebSocket } from "ws";
import * as jwt from "jsonwebtoken";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";
const redisUrl = process.env.REDIS_TEST_URL ?? "";

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

let prisma: any;
let redis: any;
let server: Server;
let port: number;
let createWebSocketServer: any;
let closeChatSockets: any;
let answerHelpRequest: any;

type Frame = any;
const frames: Record<string, Frame[]> = { buyer: [], seller: [] };

// Every socket this spec opens, so teardown closes them even when an assertion
// throws part way through. A client left open keeps the http server from closing,
// and the run then sits alive after its assertions until the job times out.
const opened: WebSocket[] = [];

const openSocket = (token: string, who: string): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    opened.push(ws);
    ws.on("message", (raw: any) => frames[who].push(JSON.parse(raw.toString())));
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    ws.on("close", (code: number) => {
      if (code === 4001) reject(new Error(`socket ${who} refused: unauthorized`));
    });
  });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

let buyerId: string;
let sellerId: string;
let shopId: string;
let helpRequestId: string;
let conversationId: string;

// A stack this spec needs and a plain integration run does not have: a redis
// server of its own, because it drives the live bus and the unseen set. Without
// one the spec is skipped rather than failed - the same reason the chat bus
// presence spec needs a binary the runner may not have.
const hasStack = /replicaSet|mongodb\+srv/.test(url) && !!redisUrl;
const describeLive = hasStack ? describe : describe.skip;
if (!hasStack) {
  console.warn("row 493 live stack skipped: needs MONGO_TEST_URL (replica set) and REDIS_TEST_URL");
}

describeLive("the seller's answer on a live stack", () => {
beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/row493-seller-answer-live.spec.ts");

  process.env.DATABASE_URL = url;
  process.env.REDIS_DATABASE_URL = redisUrl;
  process.env.ACCESS_TOKEN_SECRET = "row493-test-secret";
  process.env.KAFKA_ENABLED = "false";
  process.env.CHAT_BUS_NAMESPACE = "row493test";

  prisma = require("@packages/libs/prisma").default;
  redis = require("@packages/libs/redis").default;
  ({ createWebSocketServer, closeChatSockets } = require("../../apps/chatting-service/src/websocket"));
  ({ answerHelpRequest } = require("../../apps/order-service/src/controllers/order/cases"));

  server = createServer();
  await createWebSocketServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
}, 60000);

afterAll(async () => {
  // Everything this spec started, closed in the order that lets each one finish.
  // The sockets go first: an open websocket client is a handle that keeps the
  // http server from closing, and the server cannot close while one is attached.
  // Then closeChatSockets, which is the service's own teardown - it clears the
  // presence reaper interval and stops the live bus subscriber, and those two are
  // what kept this process alive after the run: the reaper is a 60 s interval and
  // the subscriber is an ioredis connection, so a suite that never called this
  // printed its results and then sat there until CI killed the job. --forceExit
  // would hide exactly that, and the next spec that opens a socket would inherit
  // it, so the handle is closed here instead.
  for (const ws of opened) {
    try { ws.close(); } catch {}
  }
  opened.length = 0;
  await wait(200);
  try { closeChatSockets?.(); } catch {}
  await wait(200);
  server?.closeAllConnections?.();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  // Quit and wait for the client's own close event before returning: the shared
  // client logs "Redis connection closed" from its close listener, and a log that
  // lands after jest has finished the run is a failed run with a passing suite in
  // it - which is the same kind of lie as a green skip, one layer down.
  if (redis) {
    const closed = new Promise<void>((resolve) => {
      redis.once?.("close", () => resolve());
    });
    try { await redis.quit?.(); } catch {}
    await Promise.race([closed, wait(2000)]);
  }
  await prisma?.$disconnect();
});

beforeEach(async () => {
  for (const collection of ["users", "sellers", "shops", "help_requests", "conversationGroup", "participant", "message", "notifications", "order_cases", "case_events"]) {
    await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
  }
  buyerId = hexId();
  sellerId = hexId();
  shopId = hexId();
  helpRequestId = hexId();
  await insert("users", { _id: { $oid: buyerId }, email: "b@example.test", name: "buyer", isDeleted: false, isBlocked: false });
  await insert("sellers", { _id: { $oid: sellerId }, email: "s@example.test", name: "seller", isDeleted: false, isBlocked: false });
  await insert("shops", {
    _id: { $oid: shopId },
    sellerId: { $oid: sellerId },
    name: "shop",
    slug: `shop-${shopId.slice(-8)}`,
    category: ["misc"],
    address: "1 test street",
    socialLinks: [],
    createdAt: { $date: new Date().toISOString() },
    updatedAt: { $date: new Date().toISOString() },
  });
  await insert("help_requests", {
    _id: { $oid: helpRequestId },
    orderId: { $oid: hexId() },
    userId: { $oid: buyerId },
    shopId: { $oid: shopId },
    type: "damaged",
    message: "the box arrived crushed",
    createdAt: { $date: new Date().toISOString() },
  });
  const { findOrCreatePairConversation } = require("@packages/utils/pair-conversation");
  const pair = await findOrCreatePairConversation(prisma, { userId: buyerId, sellerId });
  conversationId = pair.conversation.id;
  frames.buyer = [];
  frames.seller = [];
});

it("tells the buyer the seller answered, and counts the line", async () => {
  const buyerToken = jwt.sign({ id: buyerId, role: "user" }, "row493-test-secret", { expiresIn: "1h" });
  const sellerToken = jwt.sign({ id: sellerId, role: "seller" }, "row493-test-secret", { expiresIn: "1h" });

  await openSocket(buyerToken, "buyer");
  const seller = await openSocket(sellerToken, "seller");
  await wait(200);

  // Control: a normal chat message through the socket, which must reach the
  // buyer. If this does not arrive, the harness is wrong and nothing below means
  // anything.
  seller.send(JSON.stringify({
    toUserId: buyerId,
    conversationId,
    messageBody: "hello from the seller",
    clientMessageId: "control-1",
  }));
  for (let i = 0; i < 40 && !frames.buyer.some((f) => f?.type === "NEW_MESSAGE"); i++) await wait(50);
  const control = frames.buyer.filter((f) => f?.type === "NEW_MESSAGE");
  expect(control.length).toBe(1);
  expect(control[0].payload.content).toBe("hello from the seller");

  const unseenBefore = await redis.scard(`unseen_msgs:user_${conversationId}`);

  // The seller answers the help request, through the real controller.
  const req: any = { seller: { id: sellerId }, body: { answer: "accept" }, params: { id: helpRequestId } };
  const res: any = {
    statusCode: 0,
    body: null,
    status(code: number) { this.statusCode = code; return this; },
    json(body: any) { this.body = body; return this; },
  };
  const next = (error: any) => { throw error; };
  // Awaited. This used to be raced against a 3 s timer with a trace file and a
  // one-second interval beside it: the interval was a handle of its own, and the
  // race meant a controller that never resolved was read as a pass with an empty
  // body instead of a failure. If it hangs now the test times out and says so.
  await answerHelpRequest(req, res, next);
  expect(res.statusCode).toBe(200);

  // The line is stored: this is not a lost write.
  const stored = await prisma.message.findMany({ where: { conversationId, kind: "system" } });
  expect(stored.length).toBe(1);
  const answerText = stored[0].content as string;
  expect(answerText).toContain("The seller agreed to help");

  // Give the live bus every chance to deliver it.
  await wait(2000);

  const afterControl = frames.buyer.filter((f) => f?.type === "NEW_MESSAGE");
  const delivered = afterControl.filter((f) => String(f?.payload?.content ?? "").includes("The seller agreed to help"));
  const unseenAfter = await redis.scard(`unseen_msgs:user_${conversationId}`);

  // What the live stack shows: the row exists, the socket that just proved it
  // works receives nothing, and the badge does not count the new line.
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    storedSystemLines: stored.length,
    buyerFramesAfterControl: afterControl.length,
    answerFramesDelivered: delivered.length,
    unseenBefore,
    unseenAfter,
    answerMessageId: stored[0].id,
  }));

  // What the live stack must show now: the reader is told, and the badge counts
  // the line.
  //
  // Before row 493 this spec asserted the opposite - delivered.length 0 and
  // unseenAfter === unseenBefore - because that is what the bug looked like: the
  // row was stored, the socket that had just proved it works received nothing,
  // and the badge did not count it. The two expectations were selected by an
  // environment variable nothing in the repo sets, so the default was the
  // pre-fix assertion, which cannot pass on a tree that carries the fix. The
  // history is this comment; the branch is gone.
  expect(delivered.length).toBe(1);
  expect(unseenAfter).toBe(unseenBefore + 1);
  expect(delivered[0].payload.kind).toBe("system");
  expect(delivered[0].payload.senderType).toBe("system");
}, 60000);
});
