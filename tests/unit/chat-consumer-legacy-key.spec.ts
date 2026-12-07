// Row 433: a chat message published without a clientMessageId is keyed on
// `legacy:<senderId>:<createdAt>`, so two different messages from one sender in
// the same millisecond share a key. The unique index [conversationId,
// clientMessageId] answers the second insert with P2002, the consumer reads that
// as "already stored, skipping", resolves the offset and moves on: the second
// message is dropped with a log line and no retry.
//
// The store here enforces the index the way Mongo does - one row per
// [conversationId, clientMessageId] - so a key that collides is a row that never
// exists, not a mock detail.
//
// The second test is the one that stops the fix from being a hole: the fallback
// key exists to absorb an at-least-once redelivery of a message that carries no
// client id, and that has to keep working.

const rows: any[] = [];
const incrementUnseenCount = jest.fn(async () => undefined);

jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: (...args: any[]) => incrementUnseenCount(...(args as [])),
  unseenMessageKey: (senderType: string, senderId: string, createdAt: string) =>
    `${senderType}:${senderId}:${createdAt}`,
}));

// The consumer reads the row under the legacy key through the one door
// (packages/libs/message-read.ts) when that insert is answered by the index, so
// the store has to answer that read the way Mongo would: by the same unique
// index, [conversationId, clientMessageId].
jest.mock("@packages/libs/message-read", () => ({
  readMessage: jest.fn(async ({ where }: any) => {
    const key = where?.conversationId_clientMessageId;
    if (!key) return undefined;
    return (
      rows.find(
        (row) =>
          row.conversationId === key.conversationId &&
          row.clientMessageId === key.clientMessageId,
      ) ?? undefined
    );
  }),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: {
      create: jest.fn(async ({ data }: any) => {
        const duplicate = rows.some(
          (row) =>
            row.conversationId === data.conversationId &&
            row.clientMessageId === data.clientMessageId,
        );
        if (duplicate) {
          const error: any = new Error("E11000 duplicate key");
          error.code = "P2002";
          throw error;
        }
        const row = { id: `m${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      }),
    },
  },
}));

let runBatch: ((payload: any) => Promise<void>) | null = null;

jest.mock("@packages/libs/kafka", () => ({
  kafkaEnabled: true,
  kafka: {
    consumer: () => ({
      events: { CRASH: "consumer.crash" },
      on: jest.fn(),
      connect: jest.fn(async () => undefined),
      subscribe: jest.fn(async () => undefined),
      run: jest.fn(async ({ eachBatch }: any) => {
        runBatch = eachBatch;
      }),
    }),
  },
}));

import { startConsumer } from "../../apps/chatting-service/src/chat-message.consumer";

// No clientMessageId on either message: this is what an instance running the
// previous build publishes during a deploy, and what a message already in the
// topic from before the id existed looks like.
const message = (content: string, createdAt = "2026-12-07T09:00:00.123Z") => ({
  conversationId: "c1",
  senderId: "u1",
  senderType: "user",
  content,
  createdAt,
});

const batchFor = (messages: any[], startOffset = 7) => ({
  batch: {
    messages: messages.map((msg, index) => ({
      value: Buffer.from(JSON.stringify(msg)),
      offset: String(startOffset + index),
    })),
  },
  resolveOffset: jest.fn(),
  heartbeat: jest.fn(async () => undefined),
  commitOffsetsIfNecessary: jest.fn(async () => undefined),
});

beforeAll(async () => {
  await startConsumer();
});

beforeEach(() => {
  rows.length = 0;
  incrementUnseenCount.mockClear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("stores both messages when one sender writes twice in the same millisecond", async () => {
  const payload = batchFor([message("are you there?"), message("I can pay today")]);

  await runBatch!(payload);

  expect(rows.map((row) => row.content)).toEqual(["are you there?", "I can pay today"]);
  // Distinct keys, so the index answered neither insert as a duplicate.
  expect(rows[0].clientMessageId).not.toBe(rows[1].clientMessageId);
});

it("still stores one row when the same message is redelivered", async () => {
  // At-least-once delivery: the batch is replayed after a crash. The key is what
  // absorbs the replay, so it has to be the same key both times.
  await runBatch!(batchFor([message("I can pay today")], 7));
  await runBatch!(batchFor([message("I can pay today")], 7));

  expect(rows).toHaveLength(1);
  expect(rows[0].content).toBe("I can pay today");
});

it("counts the badge once per stored message, not once per batch", async () => {
  await runBatch!(batchFor([message("one"), message("two")]));

  expect(rows).toHaveLength(2);
  expect(incrementUnseenCount).toHaveBeenCalledTimes(2);
});

it("absorbs a redelivery of a row the previous build wrote", async () => {
  // The row the old build stored under `legacy:<sender>:<createdAt>`. A message
  // whose offset was never committed is redelivered after the deploy, and this is
  // the case the fallback key exists for: the same key, the same content, skipped
  // exactly as before.
  rows.push({
    id: "old-1",
    conversationId: "c1",
    senderId: "u1",
    senderType: "user",
    content: "I can pay today",
    clientMessageId: "legacy:u1:2026-12-07T09:00:00.123Z",
    createdAt: new Date("2026-12-07T09:00:00.123Z"),
  });

  const payload = batchFor([message("I can pay today")]);
  await runBatch!(payload);

  expect(rows).toHaveLength(1);
  expect(payload.resolveOffset).toHaveBeenCalled();
  // Nothing was stored here, so the badge is not counted again: the socket that
  // wrote the original row counted it already.
  expect(incrementUnseenCount).not.toHaveBeenCalled();
});

it("stores a second message the old build's key is already holding", async () => {
  rows.push({
    id: "old-1",
    conversationId: "c1",
    senderId: "u1",
    senderType: "user",
    content: "are you there?",
    clientMessageId: "legacy:u1:2026-12-07T09:00:00.123Z",
    createdAt: new Date("2026-12-07T09:00:00.123Z"),
  });

  await runBatch!(batchFor([message("I can pay today")]));

  // Different content under the same legacy key is a second message, not a
  // replay, so it is stored - under the content-suffixed key.
  expect(rows.map((row) => row.content)).toEqual(["are you there?", "I can pay today"]);
  expect(rows[1].clientMessageId).toMatch(/^legacy:u1:2026-12-07T09:00:00\.123Z:[0-9a-f]{64}$/);
});

it("skips a replay of the content-suffixed key", async () => {
  // The suffixed row is already stored; the batch replays it. Without this the
  // second phase would be a hole: every replay would store another row.
  const suffixed = message("I can pay today");
  rows.push({
    id: "old-1",
    conversationId: "c1",
    senderId: "u1",
    senderType: "user",
    content: "are you there?",
    clientMessageId: "legacy:u1:2026-12-07T09:00:00.123Z",
    createdAt: new Date("2026-12-07T09:00:00.123Z"),
  });
  await runBatch!(batchFor([suffixed], 7));
  const afterFirst = rows.length;
  await runBatch!(batchFor([suffixed], 7));

  expect(rows).toHaveLength(afterFirst);
});

it("stores the same sender and millisecond in two different conversations", async () => {
  // The unique index is [conversationId, clientMessageId], so the same key in two
  // conversations is two rows, not a collision. Nothing in the two-phase path may
  // turn that into a skip.
  const first = { ...message("hello"), conversationId: "c1" };
  const second = { ...message("hello"), conversationId: "c2" };

  await runBatch!(batchFor([first, second]));

  expect(rows.map((row) => row.conversationId)).toEqual(["c1", "c2"]);
});

it("still stores a message that carries a client id once, and skips its replay", async () => {
  // Row 383's path, unchanged by row 433's: a message with its own client id is
  // keyed on that id alone and a replay is answered by the index. This is here so
  // the two-phase fallback cannot drift into it.
  const withId = { ...message("I can pay today"), clientMessageId: "client-abc" };

  await runBatch!(batchFor([withId], 7));
  await runBatch!(batchFor([withId], 7));

  expect(rows).toHaveLength(1);
  expect(rows[0].clientMessageId).toBe("client-abc");
});
