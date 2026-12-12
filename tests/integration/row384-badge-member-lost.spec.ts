/**
 * Row 384, measured on a live stack: what happens to the badge when redis fails
 * at the moment a message is sent.
 *
 * The row claims two failures: a redis error is published as "0 unread", and the
 * badge member for the message is lost. The first half was fixed on master
 * (1b9ea1bb: an unknown read is not a value, so no badge frame is published). This
 * spec measures what is left, and it asserts the fixed behaviour: the send redis
 * could not count publishes no badge frame, and nothing rebuilds the lost member
 * afterwards.
 */
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { spawn, spawnSync, ChildProcess, execSync } from "child_process";
import { WebSocket } from "ws";
import * as jwt from "jsonwebtoken";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

let prisma: any;
let redis: any;
let server: Server;
let port: number;
let redisPort: number;
let redisProc: ChildProcess | null = null;
let createWebSocketServer: any;
let stopLiveBus: any;
let getUnseenCount: any;

const frames: Record<string, any[]> = { buyer: [], seller: [] };
// Sockets the test opened, so afterAll can close them even when an assertion
// throws. Without this a red leaves both sockets open, server.close() waits on
// them, and jest never exits: the run burns the job timeout instead of printing
// the assertion that failed.
let openSockets: WebSocket[] = [];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const startRedis = async () => {
  redisProc = spawn(redisBin, ["--port", String(redisPort), "--save", "", "--appendonly", "no"], {
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      execSync(`redis-cli -p ${redisPort} ping`, { stdio: "ignore" });
      return;
    } catch {
      await wait(50);
    }
  }
  throw new Error("redis did not start");
};

const openSocket = (token: string, who: string): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("message", (raw: any) => frames[who].push(JSON.parse(raw.toString())));
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed`);
};

let buyerId: string;
let sellerId: string;
let conversationId: string;

// The spec starts its own redis-server, because the assertion is what a real
// Redis does when it refuses a write (maxmemory 1, noeviction), and a mock
// cannot refuse one. So it needs a binary it can find: REDIS_TEST_BIN first, as
// CI sets it, then PATH, then the build directory the live-bus spec uses. A
// missing binary is a hard failure with a message that says what to do. The
// gate here used to be `!!process.env.REDIS_TEST_BIN`, which nothing in CI set -
// the integration step starts Redis in a container, so there is no binary on
// disk and the variable stayed empty. The spec skipped itself on every run and
// reported green for not running, which is how the one place a real Redis
// refuses a write stopped being tested at all.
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
    "No redis-server found: this spec needs a real Redis to show what a send publishes when redis refuses the badge write. Install redis-server, or set REDIS_TEST_BIN to the binary.",
  );
};

let redisBin: string;
const hasStack = /replicaSet|mongodb\+srv/.test(url);
const describeLive = hasStack ? describe : describe.skip;
if (!hasStack) {
  console.warn("row 384 live stack skipped: needs MONGO_TEST_URL (a replica set)");
}

describeLive("a redis failure at send time", () => {
  beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/row384-badge-member-lost.spec.ts");
    redisBin = findRedis();
    redisPort = 6391 + Math.floor(Math.random() * 40);
    await startRedis();

    process.env.DATABASE_URL = url;
    process.env.REDIS_DATABASE_URL = `redis://127.0.0.1:${redisPort}`;
    process.env.ACCESS_TOKEN_SECRET = "row384-test-secret";
    process.env.KAFKA_ENABLED = "false";
    process.env.CHAT_BUS_NAMESPACE = "row384test";

    prisma = require("@packages/libs/prisma").default;
    redis = require("@packages/libs/redis").default;
    ({ getUnseenCount } = require("@packages/libs/redis/message.redis"));
    ({ createWebSocketServer } = require("../../apps/chatting-service/src/websocket"));
    ({ stopLiveBus } = require("../../apps/chatting-service/src/live-bus"));

    server = createServer();
    await createWebSocketServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  }, 60000);

  afterAll(async () => {
    openSockets.forEach((ws) => ws.close());
    openSockets = [];
    // The bus holds a duplicated subscriber that reconnects for as long as redis
    // is unreachable, and this spec kills redis on purpose. Left open it holds
    // the process after the run: the suite printed its result and then never
    // exited, pass or fail, because ioredis kept retrying the dead port. Stop it
    // before the server and the client go, while it can still be quit cleanly.
    await stopLiveBus();
    await wait(100);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await prisma?.$disconnect();
    try { await redis?.disconnect?.(); } catch {}
    redisProc?.kill("SIGKILL");
    // Let the client's close listener fire before teardown ends. A console.log
    // that lands after the run makes jest exit 1 on a suite that passed, which
    // is the same kind of lie as a red that prints nothing.
    await wait(250);
  });

  it("publishes no badge frame for a message it could not count, and never repairs it", async () => {
    buyerId = hexId();
    sellerId = hexId();
    for (const collection of ["users", "sellers", "conversationGroup", "participant", "message"]) {
      await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
    }
    await insert("users", { _id: { $oid: buyerId }, email: "b@example.test", name: "buyer", isDeleted: false, isBlocked: false });
    await insert("sellers", { _id: { $oid: sellerId }, email: "s@example.test", name: "seller", isDeleted: false, isBlocked: false });
    const { findOrCreatePairConversation } = require("@packages/utils/pair-conversation");
    const pair = await findOrCreatePairConversation(prisma, { userId: buyerId, sellerId });
    conversationId = pair.conversation.id;

    const buyerToken = jwt.sign({ id: buyerId, role: "user" }, "row384-test-secret", { expiresIn: "1h" });
    const sellerToken = jwt.sign({ id: sellerId, role: "seller" }, "row384-test-secret", { expiresIn: "1h" });
    const buyer = await openSocket(buyerToken, "buyer");
    const seller = await openSocket(sellerToken, "seller");
    openSockets = [buyer, seller];
    await wait(300);

    const cli = (cmd: string) => execSync(`redis-cli -p ${redisPort} ${cmd}`, { stdio: "ignore" });
    const badgeFrames = () =>
      frames.buyer.filter((f) => f?.type === "UNSEEN_COUNT_UPDATE" && f?.payload?.conversationId === conversationId);
    const bubbles = () => frames.buyer.filter((f) => f?.type === "NEW_MESSAGE");

    // Control: redis healthy, the badge counts the message.
    seller.send(JSON.stringify({ toUserId: buyerId, conversationId, messageBody: "one", clientMessageId: "m1" }));
    for (let i = 0; i < 40 && bubbles().length < 1; i++) await wait(50);
    await wait(300);
    const healthyBadge = badgeFrames().slice(-1)[0]?.payload?.count;

    // The buyer reads that thread, so the set is empty again - the state a real
    // reader is in when the next message arrives.
    const { clearSeenMessages, unseenMessageKey } = require("@packages/libs/redis/message.redis");
    await clearSeenMessages("user", conversationId, [unseenMessageKey("seller", sellerId, bubbles()[0].payload.createdAt)]);
    const emptyAfterRead = await getUnseenCount("user", conversationId);

    // Redis is up and reads work, but writes fail: the realistic shape of a
    // redis that is failing under memory pressure rather than one that is gone.
    cli("config set maxmemory-policy noeviction");
    cli("config set maxmemory 1");

    seller.send(JSON.stringify({ toUserId: buyerId, conversationId, messageBody: "two", clientMessageId: "m2" }));
    for (let i = 0; i < 60 && bubbles().length < 2; i++) await wait(50);
    await wait(500);

    const framesDuring = badgeFrames().map((f) => f.payload.count);
    const bubblesDuring = bubbles().length;
    const rowsDuring = await prisma.message.count({ where: { conversationId } });

    // Redis recovers its ability to write.
    cli("config set maxmemory 0");
    await wait(800);
    const afterRecovery = await getUnseenCount("user", conversationId);
    const rowsAfter = await prisma.message.count({ where: { conversationId } });
    const badgeFramesTotal = badgeFrames().map((f) => f.payload.count);

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({
      healthyBadge,
      emptyAfterRead,
      bubblesDuring,
      rowsDuring,
      framesDuring,
      afterRecovery,
      rowsAfter,
      badgeFramesTotal,
    }));

    expect(rowsAfter).toBe(2);
    expect(bubblesDuring).toBe(2);
    expect(healthyBadge).toBe(1);
    expect(emptyAfterRead).toBe(0);
    // The send whose member redis refused publishes no badge at all, instead of
    // publishing a confident 0 that leaves this message out.
    //
    // This assertion used to sit behind ROW384_EXPECT=fixed, and with the
    // variable unset the else branch asserted the opposite - a final frame of 0,
    // which is the pre-fix behaviour this branch removes. Nothing ever set the
    // variable, so the spec's default encoded the bug: the day anything set
    // REDIS_TEST_BIN in CI it would have gone red for being correct, and been
    // repaired by restoring the old expectation. There is one behaviour to
    // assert now, and it is the fixed one.
    expect(framesDuring).toEqual([1]);
    // And nothing rebuilds the lost member once redis can write again.
    expect(afterRecovery).toBe(0);
  }, 120000);
});
