// A chat message is only ever shown as sent once it is stored.
//
// The socket used to push NEW_MESSAGE to both sides before the row existed and
// then swallow the insert failure, so the sender kept a bubble for a message
// the database never had and the receiver was told about it too. These tests
// drive the real socket server with the real ws client, a Prisma whose insert
// can fail, and the same guards production runs.

import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { WebSocket } from "ws";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    conversationGroup: { findUnique: jest.fn() },
    message: { create: jest.fn(), findFirst: jest.fn() },
    participant: { updateMany: jest.fn(async () => ({ count: 1 })) },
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
// One producer object for the whole file, so a test can make the publish fail
// the way a broker outage does. kafkaEnabled is read at call time, so a test
// can turn fan-out on without reloading the module.
jest.mock("@packages/libs/kafka", () => {
  const producer = {
    connect: jest.fn(async () => undefined),
    send: jest.fn(async () => undefined),
  };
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
  // A working increment returns true and a failed one returns false; the
  // function's own signature says Promise<boolean> and it has no third answer.
  // This fake used to resolve undefined, which made every send in this file
  // look uncounted: the socket then never read the count back and never
  // published a badge frame, so the cases below passed without exercising the
  // behaviour they name. Keep it a boolean.
  incrementUnseenCount: jest.fn(async () => true),
  getUnseenCount: jest.fn(async () => 1),
  clearUnseenCount: jest.fn(async () => undefined),
  unseenMessageKey: (senderType: string, senderId: string, createdAt: string) =>
    `${senderType}:${senderId}:${createdAt}`,
}));

import prisma from "@packages/libs/prisma";
import * as kafkaLib from "@packages/libs/kafka";
import { getUnseenCount, incrementUnseenCount } from "@packages/libs/redis/message.redis";
import { createWebSocketServer } from "../../apps/chatting-service/src/websocket";

const db = prisma as any;
const unseen = incrementUnseenCount as jest.Mock;
const unseenRead = getUnseenCount as jest.Mock;
const kafka = kafkaLib as any;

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

const of = (frames: any[], type: string) => frames.filter((frame) => frame.type === type);

beforeEach(async () => {
  jest.clearAllMocks();
  kafka.kafkaEnabled = false;
  db.conversationGroup.findUnique.mockResolvedValue(conversation);
  db.message.create.mockResolvedValue({ id: "m1" });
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

it("stores the message before either side hears about it", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");

  let framesOutWhenInserted = -1;
  db.message.create.mockImplementation(async () => {
    framesOutWhenInserted =
      of(buyer.frames, "NEW_MESSAGE").length + of(seller.frames, "NEW_MESSAGE").length;
    return { id: "m1" };
  });

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
      clientMessageId: "temp-1",
    }),
  );

  await waitUntil(() => of(seller.frames, "NEW_MESSAGE").length === 1);
  const echo = of(buyer.frames, "NEW_MESSAGE")[0];
  const delivered = of(seller.frames, "NEW_MESSAGE")[0];

  // The row was written before a single frame went out, and the frame carries
  // the id of the row that now exists.
  expect(framesOutWhenInserted).toBe(0);
  expect(echo.payload).toMatchObject({ id: "m1", content: "hello", clientMessageId: "temp-1" });
  expect(delivered.payload).toMatchObject({ id: "m1", content: "hello" });
  // The badge is still keyed by the message itself, so the socket's count and
  // the consumer's count are the same member.
  expect(unseen).toHaveBeenCalledWith("seller", "c1", expect.stringMatching(/^user:u1:/));
});

it("tells the sender a message was not stored, and tells the receiver nothing", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  db.message.create.mockRejectedValue(new Error("mongo is down"));

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
      clientMessageId: "temp-2",
    }),
  );

  await waitUntil(() => of(buyer.frames, "ERROR").length === 1);
  const rejection = of(buyer.frames, "ERROR")[0];
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(rejection.payload).toMatchObject({
    code: "storage_failed",
    conversationId: "c1",
    clientMessageId: "temp-2",
  });
  expect(of(buyer.frames, "NEW_MESSAGE")).toHaveLength(0);
  expect(of(seller.frames, "NEW_MESSAGE")).toHaveLength(0);
  expect(of(seller.frames, "UNSEEN_COUNT_UPDATE")).toHaveLength(0);
});

it("refuses a body over the cap and does not spend a rate-limit slot on it", async () => {
  const buyer = await connect("buyer");

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "x".repeat(2001),
      senderType: "user",
      clientMessageId: "temp-long",
    }),
  );

  await waitUntil(() => of(buyer.frames, "ERROR").length === 1);
  expect(of(buyer.frames, "ERROR")[0].payload).toMatchObject({
    code: "message_too_long",
    clientMessageId: "temp-long",
  });
  expect(db.message.create).not.toHaveBeenCalled();

  // A full window of messages still fits: the rejected one did not count.
  for (let i = 0; i < 30; i += 1) {
    buyer.ws.send(
      JSON.stringify({
        toUserId: "s1",
        conversationId: "c1",
        messageBody: `message ${i}`,
        senderType: "user",
      }),
    );
  }
  await waitUntil(() => db.message.create.mock.calls.length === 30);

  expect(db.message.create).toHaveBeenCalledTimes(30);
  expect(of(buyer.frames, "ERROR")).toHaveLength(1);
});

it("refuses a body that is not text before it looks at anything else", async () => {
  const buyer = await connect("buyer");

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: { a: 1 },
      senderType: "user",
    }),
  );

  await waitUntil(() => of(buyer.frames, "ERROR").length === 1);
  expect(of(buyer.frames, "ERROR")[0].payload).toMatchObject({ code: "message_not_text" });
  expect(db.conversationGroup.findUnique).not.toHaveBeenCalled();
  expect(db.message.create).not.toHaveBeenCalled();
  expect(of(buyer.frames, "NEW_MESSAGE")).toHaveLength(0);
});

it("answers every guard that used to return in silence", async () => {
  const buyer = await connect("buyer");

  // Not a participant.
  db.conversationGroup.findUnique.mockResolvedValue({ id: "c1", participantIds: ["s1", "u2"] });
  buyer.ws.send(
    JSON.stringify({ toUserId: "s1", conversationId: "c1", messageBody: "hi", senderType: "user" }),
  );
  await waitUntil(() => of(buyer.frames, "ERROR").length === 1);
  expect(of(buyer.frames, "ERROR")[0].payload.code).toBe("not_a_participant");

  // The other participant is not the recipient of this conversation.
  db.conversationGroup.findUnique.mockResolvedValue(conversation);
  buyer.ws.send(
    JSON.stringify({ toUserId: "u1", conversationId: "c1", messageBody: "hi", senderType: "user" }),
  );
  await waitUntil(() => of(buyer.frames, "ERROR").length === 2);
  expect(of(buyer.frames, "ERROR")[1].payload.code).toBe("invalid_recipient");

  // A lookup that throws.
  db.conversationGroup.findUnique.mockRejectedValue(new Error("mongo is down"));
  buyer.ws.send(
    JSON.stringify({ toUserId: "s1", conversationId: "c1", messageBody: "hi", senderType: "user" }),
  );
  await waitUntil(() => of(buyer.frames, "ERROR").length === 3);
  expect(of(buyer.frames, "ERROR")[2].payload.code).toBe("server_error");

  expect(db.message.create).not.toHaveBeenCalled();
  expect(of(buyer.frames, "NEW_MESSAGE")).toHaveLength(0);
});

it("reports the rate limit with a code the client can act on", async () => {
  const buyer = await connect("buyer");

  for (let i = 0; i < 31; i += 1) {
    buyer.ws.send(
      JSON.stringify({
        toUserId: "s1",
        conversationId: "c1",
        messageBody: `message ${i}`,
        senderType: "user",
      }),
    );
  }

  await waitUntil(() => of(buyer.frames, "ERROR").length === 1);
  expect(of(buyer.frames, "ERROR")[0].payload).toMatchObject({
    code: "rate_limited",
    conversationId: "c1",
  });
  expect(db.message.create).toHaveBeenCalledTimes(30);
});

it("sends a stored message even when the broker cannot take it", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  kafka.kafkaEnabled = true;
  kafka.kafka.producer().send.mockRejectedValue(new Error("broker is down"));

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
    }),
  );

  await waitUntil(() => of(seller.frames, "NEW_MESSAGE").length === 1);
  await new Promise((resolve) => setTimeout(resolve, 100));

  // The row exists, so the message is sent: a broker failure is not a failed
  // send, and the sender is not told their message was rejected.
  expect(db.message.create).toHaveBeenCalledTimes(1);
  expect(of(buyer.frames, "NEW_MESSAGE")).toHaveLength(1);
  expect(of(seller.frames, "NEW_MESSAGE")).toHaveLength(1);
  expect(of(buyer.frames, "ERROR")).toHaveLength(0);
});

it("never reports a failed badge clear as a failed send", async () => {
  const buyer = await connect("buyer");
  db.conversationGroup.findUnique.mockRejectedValue(new Error("mongo is down"));

  buyer.ws.send(JSON.stringify({ type: "MARK_AS_SEEN", conversationId: "c1" }));
  await new Promise((resolve) => setTimeout(resolve, 150));

  // MARK_AS_SEEN draws no bubble, so there is nothing for the client to
  // correct: an ERROR here would take a stored message off the screen.
  expect(of(buyer.frames, "ERROR")).toHaveLength(0);
  expect(db.message.create).not.toHaveBeenCalled();
});

// Row 386: this used to assert the opposite - that a badge clear spends the
// send's slot and is dropped, in silence, once the 30-a-minute allowance is
// gone. That shared slot is the defect the row names: a reader who scrolled a
// long thread lost their clears and then had a real message refused as "sending
// too fast". The clear now has its own budget, so it is still served when the
// send allowance is spent - and it still never answers with the send-failure
// frame, because there is no bubble to correct.
it("serves a badge clear after the send budget is spent, without a send-failure frame", async () => {
  const buyer = await connect("buyer");

  for (let i = 0; i < 30; i += 1) {
    buyer.ws.send(
      JSON.stringify({
        toUserId: "s1",
        conversationId: "c1",
        messageBody: `message ${i}`,
        senderType: "user",
      }),
    );
  }
  await waitUntil(() => db.message.create.mock.calls.length === 30);
  db.conversationGroup.findUnique.mockClear();

  buyer.ws.send(JSON.stringify({ type: "MARK_AS_SEEN", conversationId: "c1" }));
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(db.conversationGroup.findUnique).toHaveBeenCalled();
  expect(of(buyer.frames, "ERROR")).toHaveLength(0);
});

it("treats a duplicate insert as stored, not as a failed send", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  // A concurrent send of the same clientMessageId won the insert, so the unique
  // index [conversationId, clientMessageId] answered for a row that is there.
  db.message.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: "m9" });
  db.message.create.mockRejectedValue({ code: "P2002" });

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
      clientMessageId: "temp-3",
    }),
  );

  // The sender's echo is what a duplicate answers: its bubble settles against
  // the row that is already there.
  await waitUntil(() => of(buyer.frames, "NEW_MESSAGE").length === 1);

  // The read-back names the row the index matched: the id the client drew, not
  // the text and the millisecond.
  expect(db.message.findFirst).toHaveBeenLastCalledWith({
    where: { conversationId: "c1", clientMessageId: "temp-3" },
    select: { id: true },
  });
  expect(of(buyer.frames, "ERROR")).toHaveLength(0);
  expect(of(buyer.frames, "NEW_MESSAGE")[0].payload).toMatchObject({
    id: "m9",
    content: "hello",
    clientMessageId: "temp-3",
  });
  // And the receiver is told nothing a second time: one message, one bubble.
  expect(of(seller.frames, "NEW_MESSAGE")).toHaveLength(0);
});

// The two directions of row 383, with a store that enforces the index the way
// Mongo will: one row per [conversationId, clientMessageId].
const indexedStore = () => {
  const rows: any[] = [];
  db.message.create.mockImplementation(async ({ data }: any) => {
    const duplicate = rows.some(
      (row) => row.conversationId === data.conversationId && row.clientMessageId === data.clientMessageId,
    );
    if (duplicate) {
      const error: any = new Error("duplicate key");
      error.code = "P2002";
      throw error;
    }
    const row = { id: `m${rows.length + 1}`, ...data };
    rows.push(row);
    return row;
  });
  db.message.findFirst.mockImplementation(
    async ({ where }: any) =>
      rows.find(
        (row) => row.conversationId === where.conversationId && row.clientMessageId === where.clientMessageId,
      ) ?? null,
  );
  return rows;
};

it("stores one row when the same clientMessageId arrives twice", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  const rows = indexedStore();

  const frame = JSON.stringify({
    toUserId: "s1",
    conversationId: "c1",
    messageBody: "hello",
    senderType: "user",
    clientMessageId: "temp-7",
  });
  buyer.ws.send(frame);
  await waitUntil(() => of(seller.frames, "NEW_MESSAGE").length === 1);
  // The retry after a lost ack: the same bubble, the same id, a moment later.
  buyer.ws.send(frame);
  await waitUntil(() => of(buyer.frames, "NEW_MESSAGE").length === 2);

  // One row, one bubble on each side, and the insert attempted once: the retry
  // is answered from the row it already wrote.
  expect(rows).toHaveLength(1);
  expect(db.message.create).toHaveBeenCalledTimes(1);
  expect(of(seller.frames, "NEW_MESSAGE")).toHaveLength(1);
  expect(of(buyer.frames, "ERROR")).toHaveLength(0);
  // One message, one badge. The retry carries a new createdAt, so counting it
  // again would leave the badge reading two.
  expect(unseen).toHaveBeenCalledTimes(1);
});

it("stores both sends when two different ids carry the same text in the same second", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  const rows = indexedStore();

  for (const clientMessageId of ["temp-a", "temp-b"]) {
    buyer.ws.send(
      JSON.stringify({
        toUserId: "s1",
        conversationId: "c1",
        messageBody: "hello",
        senderType: "user",
        clientMessageId,
      }),
    );
    await waitUntil(() => of(seller.frames, "NEW_MESSAGE").length >= (clientMessageId === "temp-a" ? 1 : 2));
  }

  // Two bubbles for two different sends. The old key merged these into one row
  // whenever the text and the millisecond matched.
  expect(rows).toHaveLength(2);
  expect(db.message.create).toHaveBeenCalledTimes(2);
  expect(of(seller.frames, "NEW_MESSAGE")).toHaveLength(2);
});

// Row 384: the badge read is allowed to fail without taking the message with
// it, and a count it did not produce is never published.
it("delivers the message but publishes no count when the badge read failed", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  unseenRead.mockResolvedValueOnce(undefined);

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
      clientMessageId: "temp-8",
    }),
  );

  await waitUntil(() => of(seller.frames, "NEW_MESSAGE").length === 1);
  await new Promise((resolve) => setTimeout(resolve, 150));

  // The message is not held hostage to the badge.
  expect(of(seller.frames, "NEW_MESSAGE")).toHaveLength(1);
  // 0 here would say "nothing unread" about the message that just arrived.
  expect(of(seller.frames, "UNSEEN_COUNT_UPDATE")).toHaveLength(0);

  // The same send with a count that was actually read does publish it, so the
  // assertion above is not vacuous.
  unseenRead.mockResolvedValueOnce(4);
  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "again",
      senderType: "user",
      clientMessageId: "temp-9",
    }),
  );
  await waitUntil(() => of(seller.frames, "UNSEEN_COUNT_UPDATE").length === 1);
  expect(of(seller.frames, "UNSEEN_COUNT_UPDATE")[0].payload).toMatchObject({
    conversationId: "c1",
    count: 4,
  });
});

// The other half of row 384, and the one the gate above was added for: the
// count is only read when this message was actually counted. When the write
// side failed, the number a read would return is one behind the message that
// just arrived, so it is not read and not published - even though the read
// would answer happily. This case fails without the gate (it is the only one
// that does), which is what makes it worth having.
//
// The read is left answering 4 for the rest of the file; this is the last case.
it("publishes no count when the member could not be counted", async () => {
  const buyer = await connect("buyer");
  const seller = await connect("seller");
  // The increment failed; a read would answer 4 if anyone asked it.
  unseen.mockResolvedValueOnce(false);
  unseenRead.mockResolvedValue(4);

  buyer.ws.send(
    JSON.stringify({
      toUserId: "s1",
      conversationId: "c1",
      messageBody: "hello",
      senderType: "user",
      clientMessageId: "temp-10",
    }),
  );

  await waitUntil(() => of(seller.frames, "NEW_MESSAGE").length === 1);
  await new Promise((resolve) => setTimeout(resolve, 150));

  // The message is not held hostage to the badge.
  expect(of(seller.frames, "NEW_MESSAGE")).toHaveLength(1);
  // 4 here would be the count before this message, published as the count
  // after it.
  expect(of(seller.frames, "UNSEEN_COUNT_UPDATE")).toHaveLength(0);
});
