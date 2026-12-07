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
